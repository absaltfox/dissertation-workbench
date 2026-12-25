#!/usr/bin/env node
/**
 * Backup and restore helper for Turso and self-hosted libsql-server (sqld).
 *
 * Uses only Node built-ins plus @libsql/client (already a project dependency).
 *
 * Backup (streams GET /dump -> gzip + sha256, optional Cloudflare R2 / S3 upload):
 *   TURSO_DATABASE_URL=http://127.0.0.1:8080 TURSO_AUTH_TOKEN=... \
 *     node scripts/sqld-backup.mjs backup [--out-dir=./backups] [--keep=14] [--upload-s3]
 *
 * Restore (streams .sql or .sql.gz dump in bounded write batches via @libsql/client):
 *   TARGET_DATABASE_URL=http://127.0.0.1:8080 TARGET_AUTH_TOKEN=... \
 *     node scripts/sqld-backup.mjs restore --input=./backups/sqld-backup-....sql.gz \
 *     --confirm-target=127.0.0.1:8080 [--batch-size=250]
 *
 * Optional S3 / Cloudflare R2 env vars when --upload-s3 is passed:
 *   BACKUP_S3_ENDPOINT           e.g. https://<account-id>.r2.cloudflarestorage.com
 *   BACKUP_S3_BUCKET             e.g. dissertation-workbench-backups
 *   BACKUP_S3_ACCESS_KEY_ID
 *   BACKUP_S3_SECRET_ACCESS_KEY
 *   BACKUP_S3_REGION             default: auto (Cloudflare R2)
 *   BACKUP_S3_PREFIX             default: sqld-backups/
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import readline from 'node:readline';
import { Readable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import zlib from 'node:zlib';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';

/**
 * Normalizes a libsql:// or http(s):// URL into an HTTP base URL (no trailing slash).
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
  return parsed.toString().replace(/\/+$/, '');
}

/**
 * Async generator that splits a SQLite .dump stream into complete SQL statements.
 *
 * Correctly preserves:
 * - Single-quoted strings with '' escapes (including multiline text and embedded semicolons)
 * - Double-quoted identifiers with "" escapes
 * - Line comments (--) and block comments
 * - Multi-statement trigger bodies (CREATE [TEMP] TRIGGER ... BEGIN ... END;)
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
  const endsTriggerBody = (sql) => /\bEND\s*;\s*$/i.test(sql);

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
        // Skip the rest of the line comment (discard standalone comment lines when buffer is empty).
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
          if (endsTriggerBody(buf)) {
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
  contentType = 'application/gzip',
  now = new Date(),
}) {
  const baseUrl = new URL(endpoint);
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

async function uploadFileToS3(filePath, fileSha256, objectName) {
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
  });

  const body = fs.createReadStream(filePath);
  const response = await fetch(url, {
    method: 'PUT',
    headers,
    body,
    duplex: 'half',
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
    .filter((name) => /^sqld-backup-\d{8}T\d{6}Z\.sql\.gz$/.test(name))
    .sort()
    .reverse();

  let removed = 0;
  for (const name of entries.slice(keepCount)) {
    const gzPath = path.join(outDir, name);
    await fsp.rm(gzPath, { force: true });
    await fsp.rm(`${gzPath}.sha256`, { force: true });
    removed += 1;
  }
  return removed;
}

async function runBackup(flags) {
  const baseUrl = normalizeHttpBaseUrl(flags.url || process.env.TURSO_DATABASE_URL);
  const token = String(flags.token || process.env.TURSO_AUTH_TOKEN || '').trim();
  const outDir = path.resolve(String(flags['out-dir'] || './backups'));
  const keep = flags.keep !== undefined ? Number(flags.keep) : 14;

  await fsp.mkdir(outDir, { recursive: true });
  const stamp = new Date().toISOString().replace(/[:-]|\.\d{3}/g, '');
  const baseName = `sqld-backup-${stamp}.sql.gz`;
  const finalPath = path.join(outDir, baseName);
  const tmpPath = `${finalPath}.tmp`;

  const headers = token ? { authorization: `Bearer ${token}` } : {};
  const response = await fetch(`${baseUrl}/dump`, { method: 'GET', headers });
  if (!response.ok || !response.body) {
    const text = await response.text().catch(() => '');
    throw new Error(`GET /dump failed (${response.status} ${response.statusText}): ${text.slice(0, 400)}`);
  }

  const hash = crypto.createHash('sha256');
  const gzip = zlib.createGzip({ level: 6 });
  gzip.on('data', (chunk) => hash.update(chunk));

  try {
    await pipeline(
      Readable.fromWeb(response.body),
      gzip,
      fs.createWriteStream(tmpPath),
    );
    await fsp.rename(tmpPath, finalPath);
  } catch (error) {
    await fsp.rm(tmpPath, { force: true });
    throw error;
  }

  const digest = hash.digest('hex');
  await fsp.writeFile(`${finalPath}.sha256`, `${digest}  ${baseName}\n`, 'utf8');
  const stat = await fsp.stat(finalPath);
  const pruned = await pruneOldBackups(outDir, keep);

  const summary = {
    action: 'backup',
    file: finalPath,
    bytes: stat.size,
    sha256: digest,
    pruned,
  };

  if (flags['upload-s3']) {
    summary.s3 = await uploadFileToS3(finalPath, digest, baseName);
  }

  console.log(JSON.stringify(summary, null, 2));
}

async function runRestore(flags) {
  const inputPath = String(flags.input || '').trim();
  if (!inputPath) throw new Error('restore requires --input=<path-to-dump.sql[.gz]>');
  const rawUrl = String(flags.url || process.env.TARGET_DATABASE_URL || '').trim();
  const token = String(flags.token || process.env.TARGET_AUTH_TOKEN || '').trim();
  const confirmTarget = String(flags['confirm-target'] || '').trim();
  const batchSize = Math.max(1, Number(flags['batch-size'] || 250));

  const isFile = rawUrl.startsWith('file:');
  const targetHost = isFile ? rawUrl.slice('file:'.length) : new URL(normalizeHttpBaseUrl(rawUrl)).host;
  if (!confirmTarget || confirmTarget !== targetHost) {
    throw new Error(
      `Refusing to restore without exact confirmation. Pass --confirm-target=${targetHost}`
    );
  }

  const client = createClient({
    url: isFile ? rawUrl : normalizeHttpBaseUrl(rawUrl),
    authToken: token || undefined,
  });

  const fileStream = fs.createReadStream(inputPath);
  const sqlStream = inputPath.endsWith('.gz') ? fileStream.pipe(zlib.createGunzip()) : fileStream;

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
    for await (const stmt of iterSqlStatements(sqlStream)) {
      if (isSkippableDumpStatement(stmt)) continue;
      // Execute DDL (CREATE TABLE/INDEX/TRIGGER) immediately in order to preserve schema boundaries.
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
  }

  console.log(JSON.stringify({
    action: 'restore',
    target: targetHost,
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
  node scripts/sqld-backup.mjs backup [--url=<url>] [--token=<jwt>] [--out-dir=./backups] [--keep=14] [--upload-s3]
  node scripts/sqld-backup.mjs restore --input=<dump.sql|dump.sql.gz> --confirm-target=<host> [--url=<url>] [--token=<jwt>] [--batch-size=250]`);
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
