import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import zlib from 'node:zlib';
import { test } from 'node:test';
import { createClient } from '@libsql/client';
import {
  generateEd25519Keypair,
  parseEd25519PublicKey,
  signLibsqlToken,
  verifyLibsqlToken,
  writePrivateKeyFile,
} from '../scripts/libsql-jwt.mjs';
import {
  buildSigV4PutHeaders,
  decryptFileAes256Gcm,
  encryptFileAes256Gcm,
  isPrivateOrLoopbackHost,
  isSkippableDumpStatement,
  iterSqlStatements,
  normalizeHttpBaseUrl,
  parseEncryptionKey,
  sha256File,
} from '../scripts/sqld-backup.mjs';
import {
  diffDatabaseSnapshots,
  normalizeClientUrl,
  verifyMigration,
} from '../scripts/verify-db-migration.mjs';

const execFileAsync = promisify(execFile);

test('libsql-jwt generates Ed25519 keypairs, enforces bounded expiry, and verifies tokens', () => {
  const { publicKeyBase64Url, publicKeyPem, privateKeyPem } = generateEd25519Keypair();
  assert.equal(Buffer.from(publicKeyBase64Url, 'base64url').length, 32);
  assert.ok(publicKeyPem.includes('BEGIN PUBLIC KEY'));
  assert.ok(privateKeyPem.includes('BEGIN PRIVATE KEY'));

  assert.ok(parseEd25519PublicKey(publicKeyBase64Url));
  assert.ok(parseEd25519PublicKey(publicKeyPem));

  const fixedNow = 1_760_000_000;
  const rwToken = signLibsqlToken(privateKeyPem, { access: 'rw', days: 30, nowSeconds: fixedNow });
  const roToken = signLibsqlToken(privateKeyPem, { access: 'ro', days: 90, nowSeconds: fixedNow });

  const rwCheck = verifyLibsqlToken(publicKeyBase64Url, rwToken, { nowSeconds: fixedNow + 60 });
  assert.equal(rwCheck.valid, true);
  assert.equal(rwCheck.header.alg, 'EdDSA');
  assert.equal(rwCheck.payload.a, 'rw');
  assert.equal(rwCheck.payload.exp, fixedNow + 30 * 86400);

  const pemCheck = verifyLibsqlToken(publicKeyPem, roToken, { nowSeconds: fixedNow + 60 });
  assert.equal(pemCheck.valid, true);
  assert.equal(pemCheck.payload.a, 'ro');

  // Unbounded or invalid days are rejected.
  assert.throws(() => signLibsqlToken(privateKeyPem, { days: null }), /Invalid --days/);
  assert.throws(() => signLibsqlToken(privateKeyPem, { days: 0 }), /Invalid --days/);
  assert.throws(() => signLibsqlToken(privateKeyPem, { days: 9999 }), /Invalid --days/);

  // Expired token rejected.
  const expiredCheck = verifyLibsqlToken(publicKeyBase64Url, rwToken, { nowSeconds: fixedNow + 31 * 86400 });
  assert.equal(expiredCheck.valid, false);
  assert.match(expiredCheck.error, /expired/i);

  // Tampered payload rejected.
  const [h, , s] = rwToken.split('.');
  const forgedPayload = Buffer.from(JSON.stringify({ a: 'rw', iat: fixedNow })).toString('base64url');
  const tampered = verifyLibsqlToken(publicKeyBase64Url, `${h}.${forgedPayload}.${s}`, { nowSeconds: fixedNow });
  assert.equal(tampered.valid, false);

  // Wrong public key rejected.
  const otherKey = generateEd25519Keypair().publicKeyBase64Url;
  const wrongKey = verifyLibsqlToken(otherKey, rwToken, { nowSeconds: fixedNow });
  assert.equal(wrongKey.valid, false);
});

test('libsql-jwt private key storage sets 0700/0600 permissions and refuses silent overwrite', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'libsql-jwt-perms-'));
  try {
    const keyDir = path.join(tmpDir, 'keys');
    const keyFile = path.join(keyDir, 'jwt-private.pem');
    const { privateKeyPem } = generateEd25519Keypair();

    writePrivateKeyFile(keyFile, privateKeyPem);
    const dirMode = (await fs.stat(keyDir)).mode & 0o777;
    const fileMode = (await fs.stat(keyFile)).mode & 0o777;
    assert.equal(dirMode, 0o700);
    assert.equal(fileMode, 0o600);

    // Second write without force fails with EEXIST.
    assert.throws(() => writePrivateKeyFile(keyFile, privateKeyPem), /EEXIST/);

    // Explicit force overwrites and preserves 0600.
    writePrivateKeyFile(keyFile, privateKeyPem, { force: true });
    assert.equal((await fs.stat(keyFile)).mode & 0o777, 0o600);
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('CLIs reject --token flags to prevent leaking secrets to shell history and ps', async () => {
  await assert.rejects(
    execFileAsync(process.execPath, [
      path.resolve('scripts/libsql-jwt.mjs'),
      'verify',
      '--token=secret-jwt',
    ]),
    /Do not pass bearer tokens via --token/
  );
  await assert.rejects(
    execFileAsync(process.execPath, [
      path.resolve('scripts/sqld-backup.mjs'),
      'backup',
      '--token=secret-jwt',
    ]),
    /Do not pass bearer tokens via --token/
  );
  await assert.rejects(
    execFileAsync(process.execPath, [
      path.resolve('scripts/sqld-backup.mjs'),
      'restore',
      '--input=foo.sql',
      '--token=secret-jwt',
    ]),
    /Do not pass bearer tokens via --token/
  );
});

test('URL validation allows plain http:// only for loopback and Fly *.internal hosts', () => {
  assert.equal(isPrivateOrLoopbackHost('127.0.0.1'), true);
  assert.equal(isPrivateOrLoopbackHost('localhost'), true);
  assert.equal(isPrivateOrLoopbackHost('::1'), true);
  assert.equal(isPrivateOrLoopbackHost('[::1]'), true);
  assert.equal(isPrivateOrLoopbackHost('dissertation-workbench-db.internal'), true);
  assert.equal(isPrivateOrLoopbackHost('example.turso.io'), false);

  assert.equal(normalizeHttpBaseUrl('libsql://example.turso.io/'), 'https://example.turso.io');
  assert.equal(
    normalizeHttpBaseUrl('http://dissertation-workbench-db.internal:8080/'),
    'http://dissertation-workbench-db.internal:8080'
  );
  assert.equal(normalizeHttpBaseUrl('http://127.0.0.1:18080'), 'http://127.0.0.1:18080');
  assert.throws(() => normalizeHttpBaseUrl('http://example.turso.io'), /Refusing plain http:\/\//);
  assert.throws(() => normalizeHttpBaseUrl('file:/tmp/test.sqlite'), /Unsupported URL protocol/);

  assert.equal(normalizeClientUrl('file:/tmp/local.sqlite'), 'file:/tmp/local.sqlite');
  assert.equal(normalizeClientUrl('http://dissertation-workbench-db.internal:8080'), 'http://dissertation-workbench-db.internal:8080');
  assert.throws(() => normalizeClientUrl('http://public.example.com:8080'), /Refusing plain http:\/\//);
});

test('SigV4 signing enforces HTTPS on public S3/R2 endpoints and produces valid headers', () => {
  assert.throws(
    () => buildSigV4PutHeaders({
      endpoint: 'http://acct123.r2.cloudflarestorage.com',
      bucket: 'my-backups',
      objectKey: 'a.enc',
      accessKeyId: 'AKIA',
      secretAccessKey: 'SECRET',
      payloadSha256: '0'.repeat(64),
      contentLength: 10,
    }),
    /Refusing non-HTTPS S3 endpoint/
  );

  const signed = buildSigV4PutHeaders({
    endpoint: 'https://acct123.r2.cloudflarestorage.com',
    bucket: 'my-backups',
    objectKey: 'sqld-backups/sqld-backup-20261225T000000Z.sql.gz.enc',
    region: 'auto',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'SECRETEXAMPLE',
    payloadSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    contentLength: 1234,
    now: new Date('2026-12-25T00:00:00.000Z'),
  });
  assert.equal(
    signed.url,
    'https://acct123.r2.cloudflarestorage.com/my-backups/sqld-backups/sqld-backup-20261225T000000Z.sql.gz.enc'
  );
  assert.equal(signed.headers['x-amz-date'], '20261225T000000Z');
  assert.match(
    signed.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261225\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
  );
});

test('AES-256-GCM backup encryption round-trips and rejects tampered ciphertext or wrong keys', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqld-enc-test-'));
  try {
    const keyHex = crypto.randomBytes(32).toString('hex');
    const key = parseEncryptionKey(keyHex);
    const wrongKey = parseEncryptionKey(crypto.randomBytes(32).toString('hex'));

    const plainPath = path.join(tmpDir, 'plain.sql.gz');
    const encPath = path.join(tmpDir, 'backup.sql.gz.enc');
    const decPath = path.join(tmpDir, 'decrypted.sql.gz');
    const original = zlib.gzipSync(Buffer.from('SELECT 1; -- sensitive backup payload\n', 'utf8'));
    await fs.writeFile(plainPath, original);

    await encryptFileAes256Gcm(plainPath, encPath, key);
    assert.equal((await fs.stat(encPath)).mode & 0o777, 0o600);

    await decryptFileAes256Gcm(encPath, decPath, key);
    assert.deepEqual(await fs.readFile(decPath), original);

    // Wrong key fails authentication and removes partial output.
    const badKeyOut = path.join(tmpDir, 'bad-key.sql.gz');
    await assert.rejects(decryptFileAes256Gcm(encPath, badKeyOut, wrongKey), /wrong key or tampered/);
    await assert.rejects(fs.stat(badKeyOut));

    // Bit flip in ciphertext fails GCM auth tag check.
    const tamperedBytes = Buffer.from(await fs.readFile(encPath));
    tamperedBytes[22] ^= 0xff;
    const tamperedPath = path.join(tmpDir, 'tampered.sql.gz.enc');
    await fs.writeFile(tamperedPath, tamperedBytes);
    const tamperedOut = path.join(tmpDir, 'tampered-out.sql.gz');
    await assert.rejects(decryptFileAes256Gcm(tamperedPath, tamperedOut, key), /wrong key or tampered/);
    await assert.rejects(fs.stat(tamperedOut));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('iterSqlStatements handles quotes, comments, and triggers with nested CASE ... END', async () => {
  const dump = [
    'PRAGMA foreign_keys=OFF;',
    'BEGIN TRANSACTION;',
    '-- Comment with ; semicolon',
    'CREATE TABLE docs (id TEXT PRIMARY KEY, title TEXT);',
    'CREATE TABLE audit (doc_id TEXT, action TEXT);',
    "INSERT INTO docs VALUES('d1', 'Line 1; ''quoted''\nLine 2; -- not a comment');",
    '/* Block comment ; */',
    'CREATE TRIGGER trg_docs_ins AFTER INSERT ON docs BEGIN',
    "  INSERT INTO audit(doc_id, action) VALUES (NEW.id, CASE WHEN NEW.title IS NULL THEN 'empty' ELSE 'ok' END);",
    "  SELECT CASE WHEN NEW.id = '' THEN 0 ELSE 1 END;",
    'END;',
    'COMMIT;',
  ].join('\n');

  const stmts = [];
  for await (const stmt of iterSqlStatements(Readable.from([dump]))) {
    if (!isSkippableDumpStatement(stmt)) stmts.push(stmt);
  }

  assert.equal(stmts.length, 4);
  assert.match(stmts[0], /^CREATE TABLE docs/);
  assert.match(stmts[1], /^CREATE TABLE audit/);
  assert.match(stmts[2], /Line 1; ''quoted''\nLine 2; -- not a comment/);
  assert.match(stmts[3], /^CREATE TRIGGER trg_docs_ins[\s\S]*SELECT CASE[\s\S]*END;$/);
});

test('encrypted restore verifies SHA-256, authenticates GCM, and passes parity check', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqld-tools-test-'));
  try {
    const sourcePath = path.join(tmpDir, 'source.sqlite');
    const targetPath = path.join(tmpDir, 'target.sqlite');
    const gzPath = path.join(tmpDir, 'dump.sql.gz');
    const encPath = path.join(tmpDir, 'dump.sql.gz.enc');
    const keyHex = crypto.randomBytes(32).toString('hex');

    const dumpSql = [
      'PRAGMA foreign_keys=OFF;',
      'BEGIN TRANSACTION;',
      'CREATE TABLE documents (doc_id TEXT PRIMARY KEY, title TEXT);',
      'CREATE TABLE counts (doc_id TEXT PRIMARY KEY, n INTEGER);',
      "INSERT INTO documents VALUES('doc-1', 'Alpha; ''Beta''\nGamma');",
      "INSERT INTO documents VALUES('doc-2', 'Delta');",
      "INSERT INTO counts VALUES('doc-1', 1);",
      "INSERT INTO counts VALUES('doc-2', 1);",
      'CREATE INDEX idx_documents_title ON documents(title);',
      'CREATE TRIGGER trg_doc_count AFTER INSERT ON documents BEGIN',
      '  INSERT OR REPLACE INTO counts(doc_id, n) VALUES (NEW.doc_id, CASE WHEN NEW.title IS NULL THEN 0 ELSE 1 END);',
      'END;',
      'COMMIT;',
    ].join('\n');

    await fs.writeFile(gzPath, zlib.gzipSync(Buffer.from(dumpSql, 'utf8')));
    await encryptFileAes256Gcm(gzPath, encPath, parseEncryptionKey(keyHex));
    const encSha = await sha256File(encPath);
    await fs.writeFile(`${encPath}.sha256`, `${encSha}  dump.sql.gz.enc\n`, 'utf8');

    // Corrupted sidecar checksum aborts before opening target DB.
    const badTarget = path.join(tmpDir, 'never-created.sqlite');
    await assert.rejects(
      execFileAsync(process.execPath, [
        path.resolve('scripts/sqld-backup.mjs'),
        'restore',
        `--input=${encPath}`,
        `--url=file:${badTarget}`,
        `--confirm-target=${badTarget}`,
        `--sha256=${'0'.repeat(64)}`,
      ], { env: { ...process.env, BACKUP_ENCRYPTION_KEY: keyHex } }),
      /SHA-256 checksum mismatch/
    );
    await assert.rejects(fs.stat(badTarget));

    // Valid encrypted restore populates both DBs cleanly.
    for (const dbPath of [sourcePath, targetPath]) {
      await execFileAsync(process.execPath, [
        path.resolve('scripts/sqld-backup.mjs'),
        'restore',
        `--input=${encPath}`,
        `--url=file:${dbPath}`,
        `--confirm-target=${dbPath}`,
        '--batch-size=1',
      ], { env: { ...process.env, BACKUP_ENCRYPTION_KEY: keyHex } });
    }

    const report = await verifyMigration({
      sourceUrl: `file:${sourcePath}`,
      targetUrl: `file:${targetPath}`,
    });
    assert.equal(report.ok, true);
    assert.equal(report.tableCount, 2);
    assert.equal(report.indexCount, 1);
    assert.equal(report.triggerCount, 1);
    assert.equal(report.totalRowsSource, 4);
    assert.equal(report.totalRowsTarget, 4);
    assert.deepEqual(report.mismatches, []);

    // Confirm drift detection + trigger execution after restore.
    const targetClient = createClient({ url: `file:${targetPath}` });
    try {
      await targetClient.execute("INSERT INTO documents VALUES('doc-3', 'Extra')");
    } finally {
      await targetClient.close();
    }

    const drifted = await verifyMigration({
      sourceUrl: `file:${sourcePath}`,
      targetUrl: `file:${targetPath}`,
    });
    assert.equal(drifted.ok, false);
    assert.ok(drifted.mismatches.some((m) => m.kind === 'row_count_mismatch' && m.table === 'documents'));
    assert.ok(drifted.mismatches.some((m) => m.kind === 'row_count_mismatch' && m.table === 'counts'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});

test('sqld-entrypoint.sh fails closed without SQLD_AUTH_JWT_KEY or with non-standalone SQLD_NODE', async () => {
  const entrypoint = path.resolve('scripts/sqld-entrypoint.sh');
  await assert.rejects(
    execFileAsync('bash', [entrypoint], { env: { PATH: process.env.PATH, SQLD_NODE: 'standalone' } }),
    /SQLD_AUTH_JWT_KEY.*must be set/
  );
  await assert.rejects(
    execFileAsync('bash', [entrypoint], {
      env: { PATH: process.env.PATH, SQLD_AUTH_JWT_KEY: 'dummy-key', SQLD_NODE: 'primary' },
    }),
    /unauthenticated gRPC replication port/
  );
});

test('diffDatabaseSnapshots flags missing tables, triggers, and indexes', () => {
  const diff = diffDatabaseSnapshots(
    { pingMs: 5, tables: ['a', 'b'], indexes: ['idx_a'], triggers: ['trg_a'], counts: { a: 10, b: 2 } },
    { pingMs: 1, tables: ['a', 'c'], indexes: [], triggers: [], counts: { a: 9, c: 1 } },
  );
  assert.equal(diff.ok, false);
  const kinds = diff.mismatches.map((m) => m.kind).sort();
  assert.deepEqual(kinds, [
    'extra_table_in_target',
    'missing_index_in_target',
    'missing_table_in_target',
    'missing_trigger_in_target',
    'row_count_mismatch',
  ]);
});
