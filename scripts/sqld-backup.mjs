#!/usr/bin/env node
/**
 * Backup and restore helper for Turso and self-hosted libsql-server (sqld).
 *
 * Uses only Node built-ins plus @libsql/client (already a project dependency).
 * Security controls:
 * - Bearer tokens are read from env vars only (never --token CLI args).
 * - Plain http:// is allowed only for loopback (127.0.0.1, localhost, ::1) and
 *   Fly's WireGuard-encrypted *.internal network; public hosts require HTTPS/libsql://.
 * - Backup directories are created 0700 and backup files are written 0600.
 * - Off-host S3/R2 uploads require client-side AES-256-GCM encryption via
 *   BACKUP_ENCRYPTION_KEY (64-hex or 43-char base64url 32-byte key) unless
 *   --allow-unencrypted-upload is explicitly passed.
 * - Restore verifies .sha256 sidecar (or --sha256) and authenticates AES-256-GCM
 *   tags completely before executing any SQL against the target database.
 *
 * Backup:
 *   TURSO_DATABASE_URL=http://127.0.0.1:18080 TURSO_AUTH_TOKEN=... \
 *   BACKUP_ENCRYPTION_KEY=$(openssl rand -hex 32) \
 *     node scripts/sqld-backup.mjs backup [--out-dir=./backups] [--keep=14] [--upload-s3]
 *
 * Restore:
 *   TARGET_DATABASE_URL=http://127.0.0.1:18080 TARGET_AUTH_TOKEN=... \
 *   BACKUP_ENCRYPTION_KEY=... \
 *     node scripts/sqld-backup.mjs restore --input=./backups/sqld-backup-....sql.gz.enc \
 *     --confirm-target=127.0.0.1:18080 [--batch-size=250]
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';

const ENC_MAGIC = Buffer.from('SQLDENC1', 'ascii');
const ENC_IV_BYTES = 12;
const ENC_TAG_BYTES = 16;

/**
 * Returns true if hostname is loopback or Fly's WireGuard-encrypted *.internal mesh.
 */
export function isPrivateOrLoopbackHost(hostname) {
  const host = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  if (host === 'localhost' || host === '127.0.0.1' || host === '::1') return true;
  if (host.endsWith('.internal')) return true;
  return false;
}

/**
 * Normalizes a libsql:// or http(s):// URL into an HTTP base URL (no trailing slash).
 * Rejects plain http:// for non-loopback, non-*.internal hosts so bearer tokens cannot
 * accidentally traverse the public internet unencrypted.
 */
export function normalizeHttpBaseUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Database URL is required.');
  const normalized = trimmed.startsWith('libsql://')
    ? `https://${trimmed.slice('libsql://'.length)}`
    : trimmed;
  const parsed = new URL(normalized);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Expected http://, https://, or libsql://.`);
  }
  if (parsed.protocol === 'http:' && !isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Refusing plain http:// for public host "${parsed.hostname}". Use https:// or libsql:// (plain http:// is allowed only for loopback and *.internal).`
    );
  }
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Parses a 32-byte AES-256 key from either 64 hex chars or base64/base64url.
 */
export function parseEncryptionKey(rawKey) {
  const trimmed = String(rawKey || '').trim();
  if (!trimmed) return null;
  let buf;
  if (/^[0-9a-fA-F]{64}$/.test(trimmed)) {
    buf = Buffer.from(trimmed, 'hex');
  } else {
    buf = Buffer.from(trimmed, 'base64url');
  }
  if (buf.length !== 32) {
    throw new Error(`BACKUP_ENCRYPTION_KEY must decode to 32 bytes (got ${buf.length}). Generate one with: openssl rand -hex 32`);
  }
  return buf;
}

/**
 * Encrypts a file using AES-256-GCM:
 *   [8-byte magic "SQLDENC1"][12-byte random IV][ciphertext][16-byte GCM auth tag]
 */
export async function encryptFileAes256Gcm(inputPath, outputPath, keyBuffer) {
  const iv = crypto.randomBytes(ENC_IV_BYTES);
  const cipher = crypto.createCipheriv('aes-256-gcm', keyBuffer, iv);
  const out = fs.createWriteStream(outputPath, { mode: 0o600 });

  await new Promise((resolve, reject) => {
    out.on('error', reject);
    out.write(ENC_MAGIC);
    out.write(iv);
    const src = fs.createReadStream(inputPath);
    src.on('error', reject);
    cipher.on('error', reject);
    src.pipe(cipher).on('data', (chunk) => {
      if (!out.write(chunk)) {
        cipher.pause();
        out.once('drain', () => cipher.resume());
      }
    }).on('end', () => {
      out.end(cipher.getAuthTag(), resolve);
    });
  });
  await fsp.chmod(outputPath, 0o600);
}

/**
 * Decrypts and authenticates an AES-256-GCM backup file into outputPath.
 * Throws (and deletes partial output) if the header is invalid or the GCM auth tag fails.
 */
export async function decryptFileAes256Gcm(inputPath, outputPath, keyBuffer) {
  const stat = await fsp.stat(inputPath);
  const minBytes = ENC_MAGIC.length + ENC_IV_BYTES + ENC_TAG_BYTES;
  if (stat.size < minBytes) {
    throw new Error('Encrypted backup file is truncated or invalid.');
  }

  const fd = await fsp.open(inputPath, 'r');
  let header;
  let authTag;
  try {
    header = Buffer.alloc(ENC_MAGIC.length + ENC_IV_BYTES);
    await fd.read(header, 0, header.length, 0);
    authTag = Buffer.alloc(ENC_TAG_BYTES);
    await fd.read(authTag, 0, ENC_TAG_BYTES, stat.size - ENC_TAG_BYTES);
  } finally {
    await fd.close();
  }

  if (!header.subarray(0, ENC_MAGIC.length).equals(ENC_MAGIC)) {
    throw new Error('Invalid encrypted backup header (expected SQLDENC1).');
  }
  const iv = header.subarray(ENC_MAGIC.length);
  const decipher = crypto.createDecipheriv('aes-256-gcm', keyBuffer, iv);
  decipher.setAuthTag(authTag);

  const ciphertextStart = ENC_MAGIC.length + ENC_IV_BYTES;
  const ciphertextEnd = stat.size - ENC_TAG_BYTES - 1;

  try {
    const src = ciphertextEnd >= ciphertextStart
      ? fs.createReadStream(inputPath, { start: ciphertextStart, end: ciphertextEnd })
      : Readable.from([]);
    await pipeline(src, decipher, fs.createWriteStream(outputPath, { mode: 0o600 }));
    await fsp.chmod(outputPath, 0o600);
  } catch (error) {
    await fsp.rm(outputPath, { force: true });
    throw new Error(`Failed to decrypt/authenticate backup (wrong key or tampered file): ${error.message}`);
  }
}

export async function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  for await (const chunk of fs.createReadStream(filePath)) {
    hash.update(chunk);
  }
  return hash.digest('hex');
}

/**
 * Counts SQL keyword tokens outside strings/comments to distinguish nested
 * CASE ... END expressions from a CREATE TRIGGER ... BEGIN ... END; terminator.
 */
function updateTriggerNesting(stmtFragment, state) {
  // Strip single/double quoted strings and comments before scanning keywords.
  const cleaned = stmtFragment
    .replace(/'(?:''|[^'])*'/g, ' ')
    .replace(/"(?:""|[^"])*"/g, ' ')
    .replace(/\/\*[\s\S]*?\*\//g, ' ')
    .replace(/--[^\n]*/g, ' ');
  const tokens = cleaned.toUpperCase().match(/\b(?:BEGIN|CASE|END)\b/g) || [];
  for (const tok of tokens) {
    if (tok === 'BEGIN' && !state.seenBegin) {
      state.seenBegin = true;
      state.depth = 1;
    } else if (tok === 'CASE' && state.seenBegin) {
      state.depth += 1;
    } else if (tok === 'END' && state.seenBegin) {
      state.depth = Math.max(0, state.depth - 1);
    }
  }
}

/**
 * Async generator that splits a SQLite .dump stream into complete SQL statements.
 *
 * Correctly preserves:
 * - Single-quoted strings with '' escapes (including multiline text and embedded semicolons)
 * - Double-quoted identifiers with "" escapes
 * - Line comments (--) and block comments
 * - Multi-statement trigger bodies (CREATE [TEMP] TRIGGER ... BEGIN ... END;),
 *   including nested CASE ... END expressions inside triggers
 */
export async function* iterSqlStatements(readable) {
  const rl = readline.createInterface({ input: readable, crlfDelay: Infinity });
  let buf = '';
  let inSingle = false;
  let inDouble = false;
  let inBlockComment = false;
  let inTriggerBody = false;

  const stripLeadingComments = (sql) => {
    let s = sql;
    while (true) {
      const next = s
        .replace(/^\s+/, '')
        .replace(/^--[^\n]*(?:\n|$)/, '')
        .replace(/^\/\*[\s\S]*?\*\//, '');
      if (next === s) return s.trimStart();
      s = next;
    }
  };
  const isTriggerStart = (sql) => /^CREATE\s+(?:TEMP(?:ORARY)?\s+)?TRIGGER\b/i.test(stripLeadingComments(sql));
  const triggerIsComplete = (sql) => {
    const state = { seenBegin: false, depth: 0 };
    updateTriggerNesting(sql, state);
    return state.seenBegin && state.depth === 0 && /\bEND\s*;\s*$/i.test(sql);
  };

  for await (const rawLine of rl) {
    const line = `${rawLine}\n`;
    let i = 0;
    while (i < line.length) {
      const ch = line[i];
      const next = line[i + 1];

      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          if (buf.trim().length > 0) buf += '*/';
          i += 2;
          continue;
        }
        if (buf.trim().length > 0) buf += ch;
        i += 1;
        continue;
      }

      if (inSingle) {
        buf += ch;
        if (ch === "'") {
          if (next === "'") {
            buf += next;
            i += 2;
            continue;
          }
          inSingle = false;
        }
        i += 1;
        continue;
      }

      if (inDouble) {
        buf += ch;
        if (ch === '"') {
          if (next === '"') {
            buf += next;
            i += 2;
            continue;
          }
          inDouble = false;
        }
        i += 1;
        continue;
      }

      if (ch === '-' && next === '-') {
        if (buf.trim().length > 0) buf += line.slice(i);
        break;
      }

      if (ch === '/' && next === '*') {
        inBlockComment = true;
        if (buf.trim().length > 0) buf += '/*';
        i += 2;
        continue;
      }

      if (ch === "'") {
        inSingle = true;
        buf += ch;
        i += 1;
        continue;
      }

      if (ch === '"') {
        inDouble = true;
        buf += ch;
        i += 1;
        continue;
      }

      buf += ch;
      if (ch === ';') {
        if (!inTriggerBody && isTriggerStart(buf)) {
          inTriggerBody = true;
        }
        if (inTriggerBody) {
          if (triggerIsComplete(buf)) {
            const stmt = buf.trim();
            buf = '';
            inTriggerBody = false;
            if (stmt) yield stmt;
          }
        } else {
          const stmt = buf.trim();
          buf = '';
          if (stmt) yield stmt;
        }
      }
      i += 1;
    }
  }

  const tail = buf.trim();
  if (tail) yield tail;
}

/**
 * Returns true if a top-level dump wrapper statement should be skipped during batched restore
 * because the restore script manages its own bounded write transactions.
 */
export function isSkippableDumpStatement(stmt) {
  const upper = stmt.replace(/;\s*$/, '').trim().toUpperCase();
  if (!upper) return true;
  if (upper === 'BEGIN TRANSACTION' || upper === 'BEGIN' || upper === 'COMMIT' || upper === 'ROLLBACK') {
    return true;
  }
  if (/^PRAGMA\s+FOREIGN_KEYS\s*=/.test(upper)) {
    return true;
  }
  return false;
}

function hmacSha256(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

/**
 * Builds AWS Signature Version 4 headers for uploading a file to S3 / Cloudflare R2.
 */
export function buildSigV4PutHeaders({
  endpoint,
  bucket,
  objectKey,
  region = 'auto',
  accessKeyId,
  secretAccessKey,
  payloadSha256,
  contentLength,
  contentType = 'application/octet-stream',
  now = new Date(),
}) {
  const baseUrl = new URL(endpoint);
  if (baseUrl.protocol !== 'https:' && !isPrivateOrLoopbackHost(baseUrl.hostname)) {
    throw new Error(`Refusing non-HTTPS S3 endpoint "${baseUrl.origin}".`);
  }
  const cleanKey = objectKey.replace(/^\/+/, '');
  const encodedPath = `/${encodeURIComponent(bucket)}/${cleanKey.split('/').map(encodeURIComponent).join('/')}`;
  const url = `${baseUrl.origin}${encodedPath}`;

  const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
  const dateStamp = amzDate.slice(0, 8);
  const host = baseUrl.host;

  const canonicalHeaders = [
    `content-type:${contentType}`,
    `host:${host}`,
    `x-amz-content-sha256:${payloadSha256}`,
    `x-amz-date:${amzDate}`,
  ].join('\n');
  const signedHeaders = 'content-type;host;x-amz-content-sha256;x-amz-date';

  const canonicalRequest = [
    'PUT',
    encodedPath,
    '',
    `${canonicalHeaders}\n`,
    signedHeaders,
    payloadSha256,
  ].join('\n');

  const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
  const stringToSign = [
    'AWS4-HMAC-SHA256',
    amzDate,
    credentialScope,
    sha256Hex(canonicalRequest),
  ].join('\n');

  const kDate = hmacSha256(`AWS4${secretAccessKey}`, dateStamp);
  const kRegion = hmacSha256(kDate, region);
  const kService = hmacSha256(kRegion, 's3');
  const kSigning = hmacSha256(kService, 'aws4_request');
  const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

  return {
    url,
    headers: {
      'content-type': contentType,
      'content-length': String(contentLength),
      'x-amz-content-sha256': payloadSha256,
      'x-amz-date': amzDate,
      authorization: `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, SignedHeaders=${signedHeaders}, Signature=${signature}`,
    },
  };
}

async function uploadFileToS3(filePath, fileSha256, objectName, contentType) {
  const endpoint = String(process.env.BACKUP_S3_ENDPOINT || '').trim();
  const bucket = String(process.env.BACKUP_S3_BUCKET || '').trim();
  const accessKeyId = String(process.env.BACKUP_S3_ACCESS_KEY_ID || '').trim();
  const secretAccessKey = String(process.env.BACKUP_S3_SECRET_ACCESS_KEY || '').trim();
  const region = String(process.env.BACKUP_S3_REGION || 'auto').trim();
  const prefix = String(process.env.BACKUP_S3_PREFIX || 'sqld-backups/').replace(/^\/+/, '');

  if (!endpoint || !bucket || !accessKeyId || !secretAccessKey) {
    throw new Error(
      'S3 upload requires BACKUP_S3_ENDPOINT, BACKUP_S3_BUCKET, BACKUP_S3_ACCESS_KEY_ID, and BACKUP_S3_SECRET_ACCESS_KEY.'
    );
  }

  const stat = await fsp.stat(filePath);
  const objectKey = `${prefix.endsWith('/') || !prefix ? prefix : `${prefix}/`}${objectName}`;
  const { url, headers } = buildSigV4PutHeaders({
    endpoint,
    bucket,
    objectKey,
    region,
    accessKeyId,
    secretAccessKey,
    payloadSha256: fileSha256,
    contentLength: stat.size,
    contentType,
  });

  const body = fs.createReadStream(filePath);
  const response = await fetch(url, {
    method: 'PUT',
    headers,
    body,
    duplex: 'half',
    redirect: 'error',
  });
  if (!response.ok) {
    const errText = await response.text().catch(() => '');
    throw new Error(`S3 upload failed (${response.status} ${response.statusText}): ${errText.slice(0, 400)}`);
  }
  return { bucket, objectKey, bytes: stat.size };
}

async function pruneOldBackups(outDir, keepCount) {
  if (!Number.isInteger(keepCount) || keepCount <= 0) return 0;
  const entries = (await fsp.readdir(outDir))
    .filter((name) => /^sqld-backup-\d{8}T\d{6}Z\.sql\.gz(?:\.enc)?$/.test(name))
    .sort()
    .reverse();

  let removed = 0;
  for (const name of entries.slice(keepCount)) {
    const targetPath = path.join(outDir, name);
    await fsp.rm(targetPath, { force: true });
    await fsp.rm(`${targetPath}.sha256`, { force: true });
    removed += 1;
  }
  return removed;
}

async function runBackup(flags) {
  if (flags.token !== undefined) {
    throw new Error('Do not pass bearer tokens via --token (leaks to shell history and ps). Set TURSO_AUTH_TOKEN in the environment instead.');
  }
  const baseUrl = normalizeHttpBaseUrl(flags.url || process.env.TURSO_DATABASE_URL);
  const token = String(process.env.TURSO_AUTH_TOKEN || '').trim();
  const outDir = path.resolve(String(flags['out-dir'] || './backups'));
  const keep = flags.keep !== undefined ? Number(flags.keep) : 14;
  const encKey = parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);

  if (flags['upload-s3'] && !encKey && !flags['allow-unencrypted-upload']) {
    throw new Error(
      'Refusing unencrypted off-host S3/R2 upload. Set BACKUP_ENCRYPTION_KEY (openssl rand -hex 32) for AES-256-GCM encryption, or pass --allow-unencrypted-upload explicitly.'
    );
  }

  await fsp.mkdir(outDir, { recursive: true, mode: 0o700 });
  await fsp.chmod(outDir, 0o700);
  const stamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const gzName = `sqld-backup-${stamp}.sql.gz`;
  const finalName = encKey ? `${gzName}.enc` : gzName;
  const finalPath = path.join(outDir, finalName);
  const tmpGzPath = path.join(outDir, `.${gzName}.tmp`);
  const tmpEncPath = path.join(outDir, `.${finalName}.tmp`);

  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const response = await fetch(`${baseUrl}/dump`, {
    method: 'GET',
    headers,
    redirect: 'error',
  });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    throw new Error(`GET /dump failed (${response.status} ${response.statusText}): ${text.slice(0, 400)}`);
  }

  try {
    await pipeline(
      Readable.fromWeb(response.body),
      zlib.createGzip({ level: 6 }),
      fs.createWriteStream(tmpGzPath, { mode: 0o600 }),
    );
    await fsp.chmod(tmpGzPath, 0o600);

    if (encKey) {
      await encryptFileAes256Gcm(tmpGzPath, tmpEncPath, encKey);
      await fsp.rm(tmpGzPath, { force: true });
      await fsp.rename(tmpEncPath, finalPath);
    } else {
      await fsp.rename(tmpGzPath, finalPath);
    }
    await fsp.chmod(finalPath, 0o600);
  } catch (error) {
    await fsp.rm(tmpGzPath, { force: true });
    await fsp.rm(tmpEncPath, { force: true });
    throw error;
  }

  const digest = await sha256File(finalPath);
  const shaPath = `${finalPath}.sha256`;
  await fsp.writeFile(shaPath, `${digest}  ${finalName}\n`, { encoding: 'utf8', mode: 0o600 });
  await fsp.chmod(shaPath, 0o600);
  const stat = await fsp.stat(finalPath);
  const pruned = await pruneOldBackups(outDir, keep);

  const summary = {
    action: 'backup',
    file: finalPath,
    encrypted: Boolean(encKey),
    bytes: stat.size,
    sha256: digest,
    pruned,
  };

  if (flags['upload-s3']) {
    summary.s3 = await uploadFileToS3(
      finalPath,
      digest,
      finalName,
      encKey ? 'application/octet-stream' : 'application/gzip'
    );
  }

  console.log(JSON.stringify(summary, null, 2));
}

async function verifyExpectedChecksum(inputPath, explicitSha256) {
  let expected = String(explicitSha256 || '').trim().toLowerCase();
  const sidecarPath = `${inputPath}.sha256`;
  if (!expected && fs.existsSync(sidecarPath)) {
    const content = await fsp.readFile(sidecarPath, 'utf8');
    expected = content.trim().split(/\s+/)[0]?.toLowerCase() || '';
  }
  if (!expected) return null;
  const actual = await sha256File(inputPath);
  if (actual !== expected) {
    throw new Error(`SHA-256 checksum mismatch for ${inputPath}: expected ${expected}, got ${actual}. Refusing restore.`);
  }
  return actual;
}

async function runRestore(flags) {
  if (flags.token !== undefined) {
    throw new Error('Do not pass bearer tokens via --token (leaks to shell history and ps). Set TARGET_AUTH_TOKEN in the environment instead.');
  }
  const inputPath = String(flags.input || '').trim();
  if (!inputPath) throw new Error('restore requires --input=<path-to-dump.sql[.gz][.enc]>');
  const rawUrl = String(flags.url || process.env.TARGET_DATABASE_URL || '').trim();
  const token = String(process.env.TARGET_AUTH_TOKEN || '').trim();
  const confirmTarget = String(flags['confirm-target'] || '').trim();
  const batchSize = Math.max(1, Number(flags['batch-size'] || 250));

  const isFile = rawUrl.startsWith('file:');
  const targetHost = isFile ? rawUrl.slice('file:'.length) : new URL(normalizeHttpBaseUrl(rawUrl)).host;
  if (!confirmTarget || confirmTarget !== targetHost) {
    throw new Error(
      `Refusing to restore without exact confirmation. Pass --confirm-target=${targetHost}`
    );
  }

  const verifiedSha256 = await verifyExpectedChecksum(inputPath, flags.sha256);

  let effectivePath = inputPath;
  let tempDir = null;
  if (inputPath.endsWith('.enc')) {
    const encKey = parseEncryptionKey(process.env.BACKUP_ENCRYPTION_KEY);
    if (!encKey) {
      throw new Error('Encrypted backup (.enc) requires BACKUP_ENCRYPTION_KEY in the environment.');
    }
    tempDir = await fsp.mkdtemp(path.join(os.tmpdir(), 'sqld-restore-'));
    await fsp.chmod(tempDir, 0o700);
    const decryptedPath = path.join(tempDir, path.basename(inputPath, '.enc'));
    // Decrypt and verify GCM auth tag completely BEFORE executing any SQL.
    await decryptFileAes256Gcm(inputPath, decryptedPath, encKey);
    effectivePath = decryptedPath;
  }

  const client = createClient({
    url: isFile ? rawUrl : normalizeHttpBaseUrl(rawUrl),
    authToken: token || undefined,
  });

  let totalExecuted = 0;
  let totalBatches = 0;
  let pending = [];

  const flush = async () => {
    if (!pending.length) return;
    await client.batch(pending, 'write');
    totalExecuted += pending.length;
    totalBatches += 1;
    pending = [];
    if (totalBatches % 20 === 0) {
      console.error(`Restored ${totalExecuted} statements (${totalBatches} batches)...`);
    }
  };

  try {
    const fileStream = fs.createReadStream(effectivePath);
    const sqlStream = effectivePath.endsWith('.gz') ? fileStream.pipe(zlib.createGunzip()) : fileStream;

    for await (const stmt of iterSqlStatements(sqlStream)) {
      if (isSkippableDumpStatement(stmt)) continue;
      const isDdl = /^\s*(CREATE|DROP|ALTER|DELETE\s+FROM\s+sqlite_sequence)\b/i.test(stmt);
      if (isDdl) {
        await flush();
        await client.execute(stmt);
        totalExecuted += 1;
        continue;
      }
      pending.push(stmt);
      if (pending.length >= batchSize) {
        await flush();
      }
    }
    await flush();
  } finally {
    await client.close();
    if (tempDir) {
      await fsp.rm(tempDir, { recursive: true, force: true });
    }
  }

  console.log(JSON.stringify({
    action: 'restore',
    target: targetHost,
    verifiedSha256,
    statementsExecuted: totalExecuted,
    batches: totalBatches,
  }, null, 2));
}

function parseCliArgs(argv) {
  const [command = 'help', ...rest] = argv;
  const flags = {};
  for (const arg of rest) {
    if (!arg.startsWith('--')) continue;
    const eq = arg.indexOf('=');
    if (eq === -1) {
      flags[arg.slice(2)] = true;
    } else {
      flags[arg.slice(2, eq)] = arg.slice(eq + 1);
    }
  }
  return { command, flags };
}

function printUsage() {
  console.log(`Usage:
  TURSO_DATABASE_URL=<url> TURSO_AUTH_TOKEN=<jwt> [BACKUP_ENCRYPTION_KEY=<hex>] \\
    node scripts/sqld-backup.mjs backup [--out-dir=./backups] [--keep=14] [--upload-s3]

  TARGET_DATABASE_URL=<url> TARGET_AUTH_TOKEN=<jwt> [BACKUP_ENCRYPTION_KEY=<hex>] \\
    node scripts/sqld-backup.mjs restore --input=<dump.sql[.gz][.enc]> --confirm-target=<host> [--sha256=<hex>] [--batch-size=250]`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const { command, flags } = parseCliArgs(process.argv.slice(2));
  const run = async () => {
    if (command === 'help' || command === '--help' || command === '-h') {
      printUsage();
      return;
    }
    if (command === 'backup') return runBackup(flags);
    if (command === 'restore') return runRestore(flags);
    throw new Error(`Unknown command "${command}". Run with --help for usage.`);
  };
  run().catch((error) => {
    console.error(`Error: ${error.message}`);
    process.exit(1);
  });
}
