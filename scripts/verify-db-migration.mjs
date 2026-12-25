#!/usr/bin/env node
/**
 * Pre-cutover parity check between a source database (e.g. Turso) and a target
 * database (e.g. self-hosted sqld on Fly).
 *
 * Compares:
 * - User table list (sqlite_master)
 * - Exact row count for every table
 * - Index and trigger names
 * - Single-query round-trip latency (SELECT 1)
 *
 * Usage:
 *   SOURCE_DATABASE_URL=libsql://... SOURCE_AUTH_TOKEN=... \
 *   TARGET_DATABASE_URL=http://127.0.0.1:18080 TARGET_AUTH_TOKEN=... \
 *     node scripts/verify-db-migration.mjs
 */
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { createClient } from '@libsql/client';
import { isPrivateOrLoopbackHost } from './sqld-backup.mjs';

export function normalizeClientUrl(rawUrl) {
  const trimmed = String(rawUrl || '').trim();
  if (!trimmed) throw new Error('Database URL is required.');
  if (trimmed.startsWith('file:')) return trimmed;
  const parsed = new URL(trimmed.startsWith('libsql://') ? `https://${trimmed.slice('libsql://'.length)}` : trimmed);
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported URL protocol "${parsed.protocol}". Expected file:, http://, https://, or libsql://.`);
  }
  if (parsed.protocol === 'http:' && !isPrivateOrLoopbackHost(parsed.hostname)) {
    throw new Error(
      `Refusing plain http:// for public host "${parsed.hostname}". Use https:// or libsql:// (plain http:// is allowed only for loopback and *.internal).`
    );
  }
  return trimmed;
}

function quoteIdent(name) {
  return `"${String(name).replace(/"/g, '""')}"`;
}

async function inspectDatabase(client) {
  const pingStart = performance.now();
  await client.execute('SELECT 1 AS ok');
  const pingMs = Math.round((performance.now() - pingStart) * 10) / 10;

  const objectsResult = await client.execute(`
    SELECT type, name
    FROM sqlite_master
    WHERE name NOT LIKE 'sqlite_%'
      AND name NOT LIKE '_litestream_%'
      AND name NOT LIKE 'libsql_%'
    ORDER BY type, name
  `);

  const tables = [];
  const indexes = [];
  const triggers = [];

  for (const row of objectsResult.rows) {
    const type = String(row.type);
    const name = String(row.name);
    if (type === 'table') tables.push(name);
    else if (type === 'index') indexes.push(name);
    else if (type === 'trigger') triggers.push(name);
  }

  const counts = {};
  for (const table of tables) {
    const res = await client.execute(`SELECT COUNT(*) AS n FROM ${quoteIdent(table)}`);
    counts[table] = Number(res.rows[0]?.n ?? 0);
  }

  return { pingMs, tables, indexes, triggers, counts };
}

/**
 * Compares schema objects and row counts between two inspected databases.
 */
export function diffDatabaseSnapshots(source, target) {
  const mismatches = [];
  const sourceTables = new Set(source.tables);
  const targetTables = new Set(target.tables);

  for (const table of source.tables) {
    if (!targetTables.has(table)) {
      mismatches.push({ kind: 'missing_table_in_target', table });
      continue;
    }
    if (source.counts[table] !== target.counts[table]) {
      mismatches.push({
        kind: 'row_count_mismatch',
        table,
        source: source.counts[table],
        target: target.counts[table],
      });
    }
  }
  for (const table of target.tables) {
    if (!sourceTables.has(table)) {
      mismatches.push({ kind: 'extra_table_in_target', table });
    }
  }

  const sourceTriggers = new Set(source.triggers);
  const targetTriggers = new Set(target.triggers);
  for (const trig of source.triggers) {
    if (!targetTriggers.has(trig)) mismatches.push({ kind: 'missing_trigger_in_target', trigger: trig });
  }
  for (const trig of target.triggers) {
    if (!sourceTriggers.has(trig)) mismatches.push({ kind: 'extra_trigger_in_target', trigger: trig });
  }

  const sourceIndexes = new Set(source.indexes);
  const targetIndexes = new Set(target.indexes);
  for (const idx of source.indexes) {
    if (!targetIndexes.has(idx)) mismatches.push({ kind: 'missing_index_in_target', index: idx });
  }
  for (const idx of target.indexes) {
    if (!sourceIndexes.has(idx)) mismatches.push({ kind: 'extra_index_in_target', index: idx });
  }

  return {
    ok: mismatches.length === 0,
    tableCount: source.tables.length,
    indexCount: source.indexes.length,
    triggerCount: source.triggers.length,
    totalRowsSource: Object.values(source.counts).reduce((a, b) => a + b, 0),
    totalRowsTarget: Object.values(target.counts).reduce((a, b) => a + b, 0),
    sourcePingMs: source.pingMs,
    targetPingMs: target.pingMs,
    mismatches,
  };
}

export async function verifyMigration({ sourceUrl, sourceToken = '', targetUrl, targetToken = '' }) {
  const sourceClient = createClient({
    url: normalizeClientUrl(sourceUrl),
    authToken: sourceToken || undefined,
  });
  const targetClient = createClient({
    url: normalizeClientUrl(targetUrl),
    authToken: targetToken || undefined,
  });

  try {
    const [source, target] = await Promise.all([
      inspectDatabase(sourceClient),
      inspectDatabase(targetClient),
    ]);
    return diffDatabaseSnapshots(source, target);
  } finally {
    await Promise.all([sourceClient.close(), targetClient.close()]);
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  verifyMigration({
    sourceUrl: process.env.SOURCE_DATABASE_URL,
    sourceToken: process.env.SOURCE_AUTH_TOKEN || '',
    targetUrl: process.env.TARGET_DATABASE_URL,
    targetToken: process.env.TARGET_AUTH_TOKEN || '',
  })
    .then((report) => {
      console.log(JSON.stringify(report, null, 2));
      if (!report.ok) process.exit(1);
    })
    .catch((error) => {
      console.error(`Error: ${error.message}`);
      process.exit(1);
    });
}
