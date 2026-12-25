import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

// Ranking the pending lookups reads the whole backlog, so a run ranks it once and
// works through the list instead of ranking it again for every page.

let tempDir;
let db;
let catalogue;
let client;

const WORDS = ['glacier', 'pedagogy', 'proteins', 'archives', 'migration', 'housing', 'robotics', 'grammar', 'fisheries',
  'liturgy', 'magnetism', 'orchards', 'taxation', 'volcanoes', 'weaving', 'yeast', 'zoning', 'ballads', 'copyright', 'drought'];
// Distinct enough that saveCitations() does not merge any two as the same work.
const word = (n) => WORDS[n % 20];
const citation = (i) => {
  const shift = Math.floor(i / 20) * 9;
  return `${word(i + shift)}son, Q. (${1950 + i}). ${word(i * 7 + 3 + shift)} ${word(i * 3 + 1 + shift)} of ${word(i + 11)}. City: Press.`;
};
const hash = (text) => `h-${text}`;

test.before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-pending-queue-'));
  process.env.APP_DATA_DIR = tempDir;
  process.env.SQLITE_PATH = path.join(tempDir, 'metrics.sqlite');
  delete process.env.TURSO_DATABASE_URL;
  db = await import('../src/db.js');
  catalogue = await import('../src/catalogue.js');
  await db.ensureStorage();
  client = await db.getDb();
  for (let i = 0; i < 3; i++) {
    await db.saveDocumentMetadata({
      id: `doc-${i}`, title: `Doc ${i}`, author: 'A', authors: ['A'], supervisors: [], affiliation: ['UBC'], year: 2000,
      degree: i === 2 ? 'PhD' : 'MA', program: 'Education', abstract: '', subjects: [], themes: [], methodologies: [], conceptTerms: [],
    }, { syncKey: 'k' });
  }
});

test.beforeEach(async () => {
  for (const table of ['catalogue_lookups', 'document_citations', 'citations']) await client.execute(`DELETE FROM ${table}`);
  // 24 citations; some are cited by two or three documents, so rank differs from id order.
  const all = Array.from({ length: 24 }, (_, i) => citation(i));
  await db.saveCitations('doc-0', all.slice(0, 18), hash);
  await db.saveCitations('doc-1', all.slice(12, 24), hash);
  await db.saveCitations('doc-2', all.slice(16, 20), hash);
  assert.equal(await db.countPendingLookups(), 24);
});

test.after(async () => {
  await db.closeDb();
  await fs.rm(tempDir, { recursive: true, force: true });
});

const notFound = () => ({ hits: 0, found: false, author: 'x', title: 'y' });

// Runs the lookups with a stubbed catalogue; reports what was looked up and how
// often the backlog was ranked.
async function run({ onPage = null, result = notFound, ...options } = {}) {
  const pages = [];
  let rankings = 0;
  const original = client.execute.bind(client);
  client.execute = (stmt, ...rest) => {
    if (/priority_dc/.test(typeof stmt === 'string' ? stmt : stmt.sql)) rankings += 1;
    return original(stmt, ...rest);
  };
  try {
    const stats = await catalogue.runPendingCatalogueLookups({
      pageSize: 5,
      isYazAvailable: async () => true,
      lookupBatch: async (texts) => {
        pages.push(texts);
        await onPage?.(pages.length, texts);
        return texts.map(result);
      },
      ...options,
    });
    return { stats, pages, looked: pages.flat(), rankings };
  } finally {
    client.execute = original;
  }
}

test('a run looks up every pending citation once, most-cited first, ranking the backlog once', async () => {
  const expected = (await db.listPendingLookups(1000)).map((row) => row.citation_text);
  assert.notDeepEqual(expected, (await client.execute('SELECT citation_text FROM citations ORDER BY id')).rows.map((r) => r.citation_text));
  const { stats, pages, looked, rankings } = await run();
  assert.deepEqual(looked, expected);
  assert.deepEqual(pages.map((page) => page.length), [5, 5, 5, 5, 4]);
  assert.equal(stats.processed, 24);
  assert.equal(await db.countPendingLookups(), 0);
  assert.equal(rankings, 2, 'one ranking for the run, one to pick up late arrivals');
});

test('a backlog shorter than one page is ranked once', async () => {
  const { looked, rankings } = await run({ pageSize: 100 });
  assert.equal(looked.length, 24);
  assert.equal(rankings, 1);
});

test('a backlog longer than the list is worked through list by list', async () => {
  const expected = (await db.listPendingLookups(1000)).map((row) => row.citation_text);
  const { looked } = await run({ queueSize: 10 });
  assert.deepEqual(looked, expected);
});

test('the id list matches listPendingLookups for every scope', async () => {
  for (const scope of [{}, { syncKey: 'k' }, { filters: { degree: 'PhD' } }, { syncKey: 'k', filters: { degree: 'MA' } }]) {
    const rows = await db.listPendingLookups({ limit: 1000, ...scope });
    const ids = await db.listPendingLookupIds(scope);
    assert.ok(ids.length > 0);
    assert.deepEqual(ids, rows.map((row) => row.id));
    assert.deepEqual(await db.loadPendingLookups(ids, scope), rows);
  }
});

test('a scoped run stays within its scope', async () => {
  const expected = (await db.listPendingLookups({ limit: 1000, filters: { degree: 'PhD' } })).map((row) => row.citation_text);
  assert.equal(expected.length, 4);
  const { looked } = await run({ scope: { syncKey: null, filters: { degree: 'PhD' } }, pageSize: 2 });
  assert.deepEqual(looked, expected);
});

test('citations added during a run are looked up in the same run', async () => {
  const late = [citation(30), citation(31)];
  const { looked } = await run({
    onPage: async (page) => { if (page === 2) await db.saveCitations('doc-2', [...[16, 17, 18, 19].map(citation), ...late], hash); },
  });
  assert.equal(looked.length, 26);
  assert.deepEqual(looked.slice(24).sort(), late.sort());
});

test('a citation resolved elsewhere during a run is not looked up again', async () => {
  const last = (await db.listPendingLookups(1000)).at(-1);
  const { looked } = await run({
    onPage: async (page) => {
      if (page === 1) await db.saveCatalogueLookup(last.id, { hits: 2, queryAuthor: 'a', queryTitle: 't', bibId: 'b' });
    },
  });
  assert.equal(looked.length, 23);
  assert.ok(!looked.includes(last.citation_text));
});

test('a result that leaves a citation pending is not retried within the run', async () => {
  const { looked, stats } = await run({ result: () => ({ hits: null, found: null, author: 'x', title: 'y' }) });
  assert.equal(looked.length, 24);
  assert.equal(stats.skipped, 24);
  assert.equal(await db.countPendingLookups(), 24);
});

test('a transient failure ends the run and leaves the rest pending', async () => {
  const { pages, stats } = await run({ result: () => ({ hits: null, found: null, error: 'down', transient: true }) });
  assert.equal(pages.length, 1);
  assert.equal(stats.failed, 5);
  assert.equal(await db.countPendingLookups(), 24);
});

test('loading a page reads citations by primary key, not by scanning', async () => {
  let statement;
  const original = client.execute.bind(client);
  client.execute = (stmt, ...rest) => { statement = stmt; return original(stmt, ...rest); };
  try { await db.loadPendingLookups([1, 2, 3]); } finally { client.execute = original; }
  const plan = (await client.execute({ sql: `EXPLAIN QUERY PLAN ${statement.sql}`, args: statement.args })).rows.map((r) => r.detail);
  assert.ok(plan.some((detail) => /SEARCH c USING INTEGER PRIMARY KEY/.test(detail)), plan.join('\n'));
  assert.ok(!plan.some((detail) => /^SCAN (c|cl)\b/.test(detail)), plan.join('\n'));
});
