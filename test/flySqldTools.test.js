import assert from 'node:assert/strict';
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
} from '../scripts/libsql-jwt.mjs';
import {
  buildSigV4PutHeaders,
  isSkippableDumpStatement,
  iterSqlStatements,
  normalizeHttpBaseUrl,
} from '../scripts/sqld-backup.mjs';
import { diffDatabaseSnapshots, verifyMigration } from '../scripts/verify-db-migration.mjs';

const execFileAsync = promisify(execFile);

test('libsql-jwt generates Ed25519 keypairs and signs/verifies tokens in base64url and PEM formats', () => {
  const { publicKeyBase64Url, publicKeyPem, privateKeyPem } = generateEd25519Keypair();
  assert.equal(Buffer.from(publicKeyBase64Url, 'base64url').length, 32);
  assert.ok(publicKeyPem.includes('BEGIN PUBLIC KEY'));
  assert.ok(privateKeyPem.includes('BEGIN PRIVATE KEY'));

  // Both public key encodings resolve cleanly.
  assert.ok(parseEd25519PublicKey(publicKeyBase64Url));
  assert.ok(parseEd25519PublicKey(publicKeyPem));

  const fixedNow = 1_760_000_000;
  const rwToken = signLibsqlToken(privateKeyPem, { access: 'rw', days: 30, nowSeconds: fixedNow });
  const roToken = signLibsqlToken(privateKeyPem, { access: 'ro', days: null, nowSeconds: fixedNow });

  const rwCheck = verifyLibsqlToken(publicKeyBase64Url, rwToken, { nowSeconds: fixedNow + 60 });
  assert.equal(rwCheck.valid, true);
  assert.equal(rwCheck.header.alg, 'EdDSA');
  assert.equal(rwCheck.payload.a, 'rw');
  assert.equal(rwCheck.payload.exp, fixedNow + 30 * 86400);

  const pemCheck = verifyLibsqlToken(publicKeyPem, roToken, { nowSeconds: fixedNow + 10_000_000 });
  assert.equal(pemCheck.valid, true);
  assert.equal(pemCheck.payload.a, 'ro');
  assert.equal(pemCheck.payload.exp, undefined);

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

test('sqld-backup URL normalization and SigV4 header signing', () => {
  assert.equal(normalizeHttpBaseUrl('libsql://example.turso.io/'), 'https://example.turso.io');
  assert.equal(normalizeHttpBaseUrl('http://dissertation-workbench-db.internal:8080/'), 'http://dissertation-workbench-db.internal:8080');
  assert.throws(() => normalizeHttpBaseUrl('file:/tmp/test.sqlite'), /Unsupported URL protocol/);

  const signed = buildSigV4PutHeaders({
    endpoint: 'https://acct123.r2.cloudflarestorage.com',
    bucket: 'my-backups',
    objectKey: 'sqld-backups/sqld-backup-20261225T000000Z.sql.gz',
    region: 'auto',
    accessKeyId: 'AKIAEXAMPLE',
    secretAccessKey: 'SECRETEXAMPLE',
    payloadSha256: 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855',
    contentLength: 1234,
    now: new Date('2026-12-25T00:00:00.000Z'),
  });
  assert.equal(
    signed.url,
    'https://acct123.r2.cloudflarestorage.com/my-backups/sqld-backups/sqld-backup-20261225T000000Z.sql.gz'
  );
  assert.equal(signed.headers['x-amz-date'], '20261225T000000Z');
  assert.match(
    signed.headers.authorization,
    /^AWS4-HMAC-SHA256 Credential=AKIAEXAMPLE\/20261225\/auto\/s3\/aws4_request, SignedHeaders=content-type;host;x-amz-content-sha256;x-amz-date, Signature=[0-9a-f]{64}$/
  );
});

test('iterSqlStatements splits SQLite dumps with quotes, comments, and multi-statement triggers', async () => {
  const dump = [
    'PRAGMA foreign_keys=OFF;',
    'BEGIN TRANSACTION;',
    '-- Comment with ; semicolon',
    'CREATE TABLE docs (id TEXT PRIMARY KEY, title TEXT);',
    'CREATE TABLE audit (doc_id TEXT, action TEXT);',
    "INSERT INTO docs VALUES('d1', 'Line 1; ''quoted''\nLine 2; -- not a comment');",
    '/* Block comment ; */',
    'CREATE TRIGGER trg_docs_ins AFTER INSERT ON docs BEGIN',
    "  INSERT INTO audit(doc_id, action) VALUES (NEW.id, 'ins;1');",
    "  INSERT INTO audit(doc_id, action) VALUES (NEW.id, 'ins;2');",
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
  assert.match(stmts[3], /^CREATE TRIGGER trg_docs_ins[\s\S]*END;$/);
});

test('sqld-backup restore + verify-db-migration end-to-end parity check', async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'sqld-tools-test-'));
  try {
    const sourcePath = path.join(tmpDir, 'source.sqlite');
    const targetPath = path.join(tmpDir, 'target.sqlite');
    const dumpPath = path.join(tmpDir, 'dump.sql.gz');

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
      '  INSERT OR REPLACE INTO counts(doc_id, n) VALUES (NEW.doc_id, 1);',
      'END;',
      'COMMIT;',
    ].join('\n');

    await fs.writeFile(dumpPath, zlib.gzipSync(Buffer.from(dumpSql, 'utf8')));

    // Populate source DB directly via restore CLI and then target DB via restore CLI.
    for (const dbPath of [sourcePath, targetPath]) {
      await execFileAsync(process.execPath, [
        path.resolve('scripts/sqld-backup.mjs'),
        'restore',
        `--input=${dumpPath}`,
        `--url=file:${dbPath}`,
        `--confirm-target=${dbPath}`,
        '--batch-size=1',
      ]);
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

    // Confirm verifyMigration detects drift when target diverges.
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
    // Trigger fired on doc-3 insert too, proving triggers survived restore.
    assert.ok(drifted.mismatches.some((m) => m.kind === 'row_count_mismatch' && m.table === 'counts'));
  } finally {
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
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
