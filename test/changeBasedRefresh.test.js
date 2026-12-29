import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import express from 'express';
import request from 'supertest';

// Turso bills by rows read, and rebuilding the landing payloads reads millions.
// They are rebuilt when an admin job or sync has finished since they were built
// (or at a maximum age), not on every tick of the refresh timer.

let tempDir;
let db;
let routes;
let client;
let maxAgeMs;
let ttlMs;

const SYNC_KEY = 'change-refresh-key';
const loadSyncModule = async () => ({ getSyncKeyForOptions: () => SYNC_KEY });
const params = { subjectLimit: 25 };

test.before(async () => {
  tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'oc-change-refresh-'));
  process.env.APP_DATA_DIR = tempDir;
  process.env.SQLITE_PATH = path.join(tempDir, 'metrics.sqlite');
  delete process.env.TURSO_DATABASE_URL;
  ({ WORKBENCH_CACHE_MAX_AGE_MS: maxAgeMs, CACHE_TTL_MS: ttlMs } = await import('../src/config.js'));
  db = await import('../src/db.js');
  await db.ensureStorage();
  for (let i = 1; i <= 3; i++) {
    await db.saveDocumentMetadata({
      id: `1.000000${i}`, title: `Dissertation ${i}`, author: `Author ${i}`, authors: [`Author ${i}`],
      supervisors: [], affiliation: ['UBC'], year: 2000 + i, degree: 'MA', program: 'Education',
      abstract: `Abstract ${i}`, subjects: ['education'], themes: [], methodologies: [], conceptTerms: [],
    }, { syncKey: SYNC_KEY });
  }
  client = await db.getDb();
  routes = await import('../src/routes/metricsRoutes.js');
});

test.after(async () => {
  await db.closeDb();
  await fs.rm(tempDir, { recursive: true, force: true });
});

async function finishJob(finishedAt = new Date().toISOString()) {
  const id = await db.createAdminJob({ type: 'theme_recompute', label: 'x', params: {} });
  await db.finishAdminJob(id, { status: 'completed', finishedAt });
  return id;
}

function warmer() {
  const metricsCache = new Map();
  const metricsInflight = new Map();
  return {
    metricsCache,
    metricsInflight,
    warm: () => routes.warmWorkbenchLandingCache({ metricsCache, metricsInflight, loadSyncModule, params }),
    // Pretends every cached slice was built this long ago.
    age: (ms) => { for (const entry of metricsCache.values()) entry.timestamp -= ms; },
    // Makes the next check read the database instead of the 30 s memo.
    expireCheck: () => routes.resetTopicsGenerationMemo(metricsCache),
  };
}

async function captureSql(fn) {
  const original = client.execute.bind(client);
  const seen = [];
  client.execute = (stmt, ...rest) => {
    seen.push(typeof stmt === 'string' ? stmt : stmt.sql);
    return original(stmt, ...rest);
  };
  try { await fn(); } finally { client.execute = original; }
  return seen;
}

test('the activity version changes when a job or a sync finishes, not when one starts', async () => {
  const before = await db.getJobActivity();
  const jobId = await db.createAdminJob({ type: 'theme_recompute', label: 'x', params: {} });
  const started = await db.getJobActivity();
  assert.equal(started.version, before.version);
  assert.equal(started.running, true);

  await db.finishAdminJob(jobId, { status: 'completed', finishedAt: '2031-01-01T00:00:00.000Z' });
  const finished = await db.getJobActivity();
  assert.notEqual(finished.version, before.version);
  assert.equal(finished.running, false);

  const runId = await db.createSyncRun(SYNC_KEY, 'test');
  assert.equal((await db.getJobActivity()).version, finished.version);
  await db.updateSyncRun(runId, { status: 'completed', finishedAt: '2031-01-01T00:00:00.000Z' });
  assert.notEqual((await db.getJobActivity()).version, finished.version);
});

test('a finished job is noticed whatever its machine\'s clock says', async () => {
  const seen = new Set([(await db.getJobActivity()).version]);
  for (const stamp of ['2031-02-01T00:00:10.000Z', '2031-02-01T00:00:09.000Z', '2031-02-01T00:00:09.000Z', '1999-01-01T00:00:00.000Z']) {
    await finishJob(stamp);
    seen.add((await db.getJobActivity()).version);
  }
  assert.equal(seen.size, 5);
});

test('starting jobs never changes the version, however long the job history is', async () => {
  for (let i = 0; i < 60; i++) await finishJob(new Date(Date.UTC(2030, 0, 1, 0, i)).toISOString());
  const { version } = await db.getJobActivity();
  const started = [];
  for (let i = 0; i < 10; i++) {
    started.push(await db.createAdminJob({ type: 'theme_recompute', label: 'x', params: {} }));
    assert.equal((await db.getJobActivity()).version, version);
  }
  // The oldest of several running jobs is still noticed when it finishes.
  await db.finishAdminJob(started[0], { status: 'completed', finishedAt: '2031-03-01T00:00:00.000Z' });
  const after = await db.getJobActivity();
  assert.notEqual(after.version, version);
  assert.equal(after.running, true);
  for (const id of started.slice(1)) await db.finishAdminJob(id, { status: 'completed' });
  assert.equal((await db.getJobActivity()).running, false);
});

test('the boot schema pass builds no index over the job history', async () => {
  // finished_at sits behind each job's log, so building one reads the whole table;
  // a cold build can exceed Turso's transaction limit and stop the server booting.
  const names = (await client.execute("SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = 'admin_jobs' AND sql LIKE '%finished_at%'")).rows;
  assert.deepEqual(names, []);
});

test('warmup rebuilds nothing while the data is unchanged, however often it runs', async () => {
  const w = warmer();
  assert.equal((await w.warm()).rebuilt, 4);
  w.age(ttlMs * 6);
  w.expireCheck();
  const sql = await captureSql(async () => assert.equal((await w.warm()).rebuilt, 0));
  assert.deepEqual(sql.filter((s) => /\bdocuments\b/.test(s)), [], 'an unchanged check must not touch documents');
});

test('warmup rebuilds every slice once a job has finished, even inside the TTL', async () => {
  const w = warmer();
  await w.warm();
  await finishJob();
  w.expireCheck();
  assert.equal((await w.warm()).rebuilt, 4);
  assert.equal((await w.warm()).rebuilt, 0);
});

test('warmup rebuilds at the maximum age even without a finished job', async () => {
  const w = warmer();
  await w.warm();
  w.age(maxAgeMs + 1000);
  assert.equal((await w.warm()).rebuilt, 4);
});

test('a job finishing while a slice is being built leaves that slice out of date', async () => {
  const w = warmer();
  let finished = false;
  await routes.warmWorkbenchLandingCache({
    metricsCache: w.metricsCache, metricsInflight: w.metricsInflight, params,
    loadSyncModule: async () => {
      if (!finished) { finished = true; await finishJob(); }
      return loadSyncModule();
    },
  });
  assert.equal(finished, true);
  w.expireCheck();
  assert.ok((await w.warm()).rebuilt > 0);
});

function makeApp({ metricsCache, metricsInflight }) {
  const app = express();
  app.use('/api', routes.createMetricsRouter({ metricsCache, metricsInflight, loadSyncModule }));
  return app;
}
const FILTERED = '/api/workbench/analytics?degree=MA';
const settle = async (inflight) => { await Promise.allSettled([...inflight.values()]); };

test('a filtered view is reused past the TTL until a job finishes, then refreshed in the background', async () => {
  const w = warmer();
  const app = makeApp(w);
  await request(app).get(FILTERED).expect(200);
  w.age(ttlMs * 6);
  w.expireCheck();
  const unchanged = await captureSql(async () => {
    await request(app).get(FILTERED).expect(200);
    await settle(w.metricsInflight);
  });
  assert.deepEqual(unchanged.filter((s) => /\bdocuments\b/.test(s)), []);

  await finishJob();
  w.expireCheck();
  const changed = await captureSql(async () => {
    await request(app).get(FILTERED).expect(200);
    await settle(w.metricsInflight);
  });
  assert.ok(changed.some((s) => /\bdocuments\b/.test(s)));
  const [entry] = [...w.metricsCache.values()];
  assert.ok(Date.now() - entry.timestamp < ttlMs, 'the entry was rebuilt');
});

test('when job activity cannot be read, slices expire after the TTL as before', async () => {
  const w = warmer();
  const app = makeApp(w);
  const original = client.execute.bind(client);
  client.execute = (stmt, ...rest) => {
    const sql = typeof stmt === 'string' ? stmt : stmt.sql;
    if (/FROM admin_jobs/.test(sql)) return Promise.reject(new Error('unavailable'));
    return original(stmt, ...rest);
  };
  try {
    await request(app).get(FILTERED).expect(200);
    const [entry] = [...w.metricsCache.values()];
    assert.equal(entry.dataVersion, null);
    w.age(ttlMs + 1000);
    const { timestamp } = entry;
    await request(app).get(FILTERED).expect(200);
    await settle(w.metricsInflight);
    assert.notEqual([...w.metricsCache.values()][0].timestamp, timestamp);
  } finally {
    client.execute = original;
  }
});

test('a build that was running when the caches were cleared is not cached', async () => {
  const w = warmer();
  let cleared = false;
  const app = express();
  app.use('/api', routes.createMetricsRouter({
    metricsCache: w.metricsCache,
    metricsInflight: w.metricsInflight,
    loadSyncModule: async () => {
      if (!cleared) { // an admin write lands during the build
        cleared = true;
        await new Promise(setImmediate);
        w.metricsInflight.clear();
        w.metricsCache.clear();
      }
      return loadSyncModule();
    },
  }));
  await request(app).get(FILTERED).expect(200);
  assert.equal(cleared, true);
  assert.equal(w.metricsCache.size, 0);
  await request(app).get(FILTERED).expect(200);
  assert.equal(w.metricsCache.size, 1);
});

test('deleting a cached PDF entry clears the payload caches', async () => {
  const { createAdminOperationsRouter } = await import('../src/routes/adminOperationsRoutes.js');
  let clears = 0;
  const app = express();
  app.use('/api/admin', createAdminOperationsRouter({ loadSyncModule, clearMetricsCache: () => { clears += 1; } }));
  await request(app).delete('/api/admin/cache/1.0000001').expect(200);
  assert.equal(clears, 1);
});

test('admin status polls count documents and topics once until a job finishes, and live while one runs', async () => {
  const poll = async () => { await db.getTopicBuildStatus(); await db.getPolledDocumentCacheStats(); };
  const counted = async (fn) => (await captureSql(fn)).filter((s) => /FROM document_topics|FROM documents d/.test(s)).length;

  await finishJob();
  assert.equal(await counted(poll), 2);
  assert.equal(await counted(poll), 0);

  const jobId = await db.createAdminJob({ type: 'theme_recompute', label: 'x', params: {} });
  assert.equal(await counted(poll), 2);
  assert.equal(await counted(poll), 2);

  await db.finishAdminJob(jobId, { status: 'completed', finishedAt: new Date().toISOString() });
  assert.equal(await counted(poll), 2);
  assert.equal(await counted(poll), 0);
});

test('the pending lookup count is reused beyond two minutes, until a job finishes', async (t) => {
  db.clearCatalogueLookupStatsCache();
  const counted = async () => (await captureSql(() => db.getCatalogueLookupStats())).filter((s) => /FROM citations c\b/.test(s)).length;
  assert.equal(await counted(), 1);
  const start = Date.now();
  t.mock.method(Date, 'now', () => start + 60 * 60 * 1000);
  assert.equal(await counted(), 0);
  await finishJob();
  assert.equal(await counted(), 1);
});

test('methodologyConceptMatrix: the single projection query equals the legacy json_each queries', async () => {
  // Pseudo-random corpus with more than 10 methodologies and concepts, many ties,
  // and documents with zero to four methodologies and up to 14 concepts.
  let seed = 7;
  const next = (n) => { seed = (seed * 1103515245 + 12345) % 2147483648; return Math.floor((seed / 2147483648) * n); };
  const pick = (count, size, name) => [...new Set(Array.from({ length: count }, () => `${name} ${next(size)}`))];
  const docs = Array.from({ length: 160 }, (_, i) => ({
    doc: {
      id: `matrix-${i}`, title: `Matrix ${i}`, author: `A ${i}`, year: 2000 + (i % 9),
      degree: i % 3 ? 'MA' : 'PhD', program: 'Education', affiliation: ['UBC'], supervisors: [], abstract: 'a', subjects: ['s'],
      methodologies: pick(next(5), 14, 'method'),
      conceptTerms: pick(next(15), 25, 'concept'),
    },
  }));
  // A concept that ranks in the top 10 only through a methodology that does not.
  for (let i = 0; i < 160; i++) {
    if (i % 8 === 0) docs[i].doc.conceptTerms = ['aaa lone concept', ...docs[i].doc.conceptTerms.slice(0, 5)];
  }
  await db.saveDocumentMetadataBatch(docs.map((item) => ({ ...item, syncKey: 'matrix' })));
  try {
    for (const filters of [{}, { degree: 'MA' }, { degree: 'PhD' }, { degree: 'none such' }]) {
      const read = async (ready) => {
        db.__setDocumentTermsReadyForTesting(ready);
        return (await db.getDocumentServingAnalytics({ syncKey: 'matrix', filters })).methodologyConceptMatrix;
      };
      const legacy = await read(false);
      assert.deepEqual(await read(true), legacy, JSON.stringify(filters));
      if (filters.degree !== 'none such') {
        assert.equal(legacy.concepts.length, 10);
        assert.ok(legacy.matrix.flat().some((count) => count > 0));
      }
    }
  } finally {
    db.__setDocumentTermsReadyForTesting(false);
  }
});

test('methodologyConceptMatrix: a top concept without a cell in the top methodologies is kept', async () => {
  // Ten methodologies fill the top list; one concept appears only with an eleventh.
  const docs = [];
  for (let m = 0; m < 10; m++) for (let i = 0; i < 3; i++) {
    docs.push({ doc: { id: `keep-${m}-${i}`, title: 't', year: 2001, degree: 'MA', methodologies: [`m${m}`], conceptTerms: ['shared'] } });
  }
  docs.push({ doc: { id: 'keep-rare', title: 't', year: 2001, degree: 'MA', methodologies: ['zz rare'], conceptTerms: ['only rare'] } });
  await db.saveDocumentMetadataBatch(docs.map((item) => ({ ...item, syncKey: 'keep' })));
  try {
    db.__setDocumentTermsReadyForTesting(false);
    const legacy = (await db.getDocumentServingAnalytics({ syncKey: 'keep' })).methodologyConceptMatrix;
    db.__setDocumentTermsReadyForTesting(true);
    const projected = (await db.getDocumentServingAnalytics({ syncKey: 'keep' })).methodologyConceptMatrix;
    assert.deepEqual(legacy.concepts, ['shared', 'only rare']);
    assert.deepEqual(projected, legacy);
  } finally {
    db.__setDocumentTermsReadyForTesting(false);
  }
});
