import express from 'express';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  PORT, PUBLIC_MAX_RECORDS, PUBLIC_SCAN_LIMIT, EXPOSE_ERROR_DETAILS,
  DEFAULT_TERM, DEFAULT_SOURCE, TRUST_PROXY, WORKBENCH_CACHE_REFRESH_MS,
  DOCUMENTS_INDEX_MIGRATION_DELAY_MS, DOCUMENTS_INDEX_MIGRATION_RETRY_MS,
  CITATION_SCAN_NIGHTLY_ENABLED, CITATION_SCAN_NIGHTLY_HOUR_LOCAL, CONCEPT_REBUILD_NIGHTLY_ENABLED,
  validateRuntimeSecrets, ADMIN_ALLOWED_NETWORKS
} from './config.js';
import {
  checkCacheIntegrity, ensureStorage, getDb, logCacheStats, closeDb,
  initDocumentTermsReadiness, isDocumentTermsReady, runDocumentTermsBackfillOnce,
  scheduleDocumentServingIndexes
} from './db.js';
import { ensureDefaultAdmin } from './auth.js';
import { createBoundedCache } from './boundedCache.js';
import { getConceptPipelineStatus } from './conceptsPipeline.js';
import {
  createAndStartAdminWorkerJob, dispatchAdminJobFollowups
} from './services/adminWorker.js';
import { logger } from './logger.js';
import {
  msUntilNextDailyHour,
  scheduleDaily as scheduleDailyTimer,
} from './dailyScheduler.js';
import { getConfiguredApiKey } from './secrets.js';
import { getTrustedClientIp } from './requestSecurity.js';
import { applyCompression, applySecurityHeaders } from './middleware/http.js';
import { createAdminNetworkGate } from './middleware/adminNetwork.js';
import { requireAdmin, requireCsrf } from './middleware/adminAuth.js';
import { createPublicRateLimit } from './middleware/rateLimit.js';
import { createAuthRouter } from './routes/authRoutes.js';
import { createAdminJobsRouter } from './routes/adminJobsRoutes.js';
import { createAdminImportRouter } from './routes/adminImportRoutes.js';
import { createAdminOperationsRouter } from './routes/adminOperationsRoutes.js';
import { createAdminTopicLabelsRouter } from './routes/adminTopicLabelsRoutes.js';
import { createAdminUsersRouter } from './routes/adminUsersRoutes.js';
import { createInternalWorkerRouter } from './routes/internalWorkerRoutes.js';
import {
  clearCacheAfterLocalTopicsWrite,
  createMetricsRouter,
  warmWorkbenchLandingCache,
} from './routes/metricsRoutes.js';
import { createPublicRouter } from './routes/publicRoutes.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const publicDir = path.join(__dirname, '..', 'public');

const metricsCache = createBoundedCache(300);
const metricsInflight = new Map();
let stopDailyConceptScheduler = null;
let stopDailyCitationScanScheduler = null;
let stopWorkbenchCacheWarmup = null;
let stopAdminJobFollowupDispatcher = null;
let stopDocumentsIndexMigration = null;
const DAILY_CONCEPT_REBUILD_HOUR_LOCAL = 2;
const ADMIN_JOB_FOLLOWUP_INTERVAL_MS = 5_000;

// Sync pulls in the metrics/PDF pipeline and is only needed for admin import
// workflows. Loading it lazily keeps normal API startup cheaper and avoids
// unnecessary side effects during lightweight route tests.
async function loadSyncModule() {
  return import('./sync.js');
}

export { msUntilNextDailyHour };

export function scheduleDaily(hourLocal, fn, options = {}) {
  return scheduleDailyTimer(hourLocal, fn, {
    ...options,
    onError: options.onError || ((error, label) => {
      logger.error(`Scheduled ${label} failed to start`, { error: error?.message || String(error) });
    }),
  });
}

async function startConceptRebuildJob(trigger) {
  const result = await createAndStartAdminWorkerJob({
    type: 'concept_rebuild',
    label: trigger === 'scheduled' ? 'Scheduled PatternRank Partition' : 'Startup PatternRank Partition',
    params: { method: 'patternrank_incremental', trigger },
    singleInstance: true,
  });
  if (result.alreadyRunning) {
    logger.info('Concept rebuild job already running', { trigger, jobId: result.jobId });
    return result;
  }
  logger.info('Concept rebuild job started', { trigger, jobId: result.jobId, runnerType: result.runnerType });
  return result;
}

function scheduleDailyConceptRebuildJob() {
  return scheduleDaily(DAILY_CONCEPT_REBUILD_HOUR_LOCAL, () => (
    startConceptRebuildJob('scheduled')
  ), { label: 'concept rebuild job' });
}

export async function startCitationScanJob(trigger) {
  const result = await createAndStartAdminWorkerJob({
    type: 'citation_scan',
    label: trigger === 'scheduled' ? 'Scheduled Citation Scan' : 'Citation Scan',
    params: { trigger, retryFailures: false },
    singleInstance: true,
  });
  if (result.alreadyRunning) {
    logger.info('Citation scan job already running', { trigger, jobId: result.jobId });
    return result;
  }
  logger.info('Citation scan job started', { trigger, jobId: result.jobId, runnerType: result.runnerType });
  return result;
}

function scheduleDailyCitationScanJob() {
  return scheduleDaily(CITATION_SCAN_NIGHTLY_HOUR_LOCAL, () => (
    startCitationScanJob('scheduled')
  ), { label: 'citation scan job' });
}

// --- Request helpers ---

function getClientIp(req) {
  return getTrustedClientIp(req);
}

// --- App ---

export const app = express();

app.set('trust proxy', TRUST_PROXY);
app.use(applySecurityHeaders);
app.use(applyCompression);
app.use((req, _res, next) => {
  logger.info(`${req.method} ${req.path}`, { ip: getClientIp(req) });
  next();
});
// Worker artifact uploads can be substantially larger than normal API JSON.
// Mount them before the global 64 KB parser so the router's authenticated,
// route-specific raw body limits handle these requests instead.
app.use('/api/internal', createInternalWorkerRouter());
// Gate login and admin surfaces by network before any body parsing or CSRF
// handling so outside clients see a uniform 404. Express matches these
// prefixes case-insensitively and ignores trailing slashes. /api/internal
// (worker callbacks) is deliberately never gated.
app.use(['/api/auth', '/api/admin'], createAdminNetworkGate({ blockList: ADMIN_ALLOWED_NETWORKS, getClientIp }));
app.use(express.json({ limit: '64kb' }));
app.use(requireCsrf);

// --- Health ---

app.get('/api/health', (_req, res) => {
  res.status(200).json({ ok: true, timestamp: new Date().toISOString() });
});

app.use('/api/auth', createAuthRouter({ getClientIp }));

// Builds already running may have read the old data, so they are dropped too: their
// results are then not cached.
const clearMetricsCache = () => {
  metricsInflight.clear();
  metricsCache.clear();
};
const clearAfterBandWrite = () => {
  metricsInflight.clear();
  clearCacheAfterLocalTopicsWrite(metricsCache);
};

app.use('/api/admin', requireAdmin, createAdminUsersRouter());
app.use('/api/admin', requireAdmin, createAdminImportRouter({ loadSyncModule, clearMetricsCache }));
app.use('/api/admin', requireAdmin, createAdminOperationsRouter({ loadSyncModule, clearMetricsCache }));
app.use('/api/admin', requireAdmin, createAdminTopicLabelsRouter({ clearMetricsCache, clearAfterBandWrite }));
app.use('/api/admin', requireAdmin, createAdminJobsRouter({ loadSyncModule, clearMetricsCache }));
app.use('/api', createPublicRateLimit());
app.use('/api', createPublicRouter());
app.use('/api', createMetricsRouter({ metricsCache, metricsInflight, loadSyncModule }));

// --- Static files ---

app.use('/vendor/chart.js', express.static(path.join(__dirname, '..', 'node_modules', 'chart.js', 'dist', 'chart.umd.js')));
app.use('/vendor/d3.js', express.static(path.join(__dirname, '..', 'node_modules', 'd3', 'dist', 'd3.min.js')));

app.get('/', (_req, res) => {
  res.sendFile(path.join(publicDir, 'index.html'));
});
app.use(express.static(publicDir, { index: false }));

app.use((_req, res) => {
  res.status(404).json({ error: 'Not found' });
});

app.use((error, req, res, _next) => {
  logger.error('Request error', {
    path: req.path,
    error: error.message,
    cause: error.cause ? (error.cause.message || String(error.cause)) : undefined,
    stack: error.stack
  });
  if (res.headersSent) return;
  const statusCode = Number(error?.statusCode || error?.status || 500);
  const safeStatus = statusCode >= 400 && statusCode < 600 ? statusCode : 500;
  const publicMessage = error?.publicMessage || (EXPOSE_ERROR_DETAILS && error instanceof Error ? error.message : null);
  res.status(safeStatus).json({
    error: safeStatus === 503 ? 'Service unavailable' : 'Internal server error',
    message: publicMessage || 'Unexpected error'
  });
});

// --- Startup ---

export async function start() {
  validateRuntimeSecrets();
  await ensureStorage();
  await getDb();
  await ensureDefaultAdmin();

  try {
    await logCacheStats();
    await checkCacheIntegrity();
  } catch (e) {
    logger.warn('Cache check on startup failed', { error: e.message });
  }

  const server = app.listen(PORT, () => {
    logger.info(`Dissertation Workbench running at http://localhost:${PORT}`);
  });

  const warmWorkbenchCache = async (trigger = 'scheduled') => {
    const apiKey = await getConfiguredApiKey();
    // Mirror public/index.html defaults after public guardrails are applied.
    const params = {
      maxRecords: PUBLIC_MAX_RECORDS,
      pageSize: 20,
      scanLimit: PUBLIC_SCAN_LIMIT,
      subjectLimit: 20,
      index: '',
      query: undefined,
      term: DEFAULT_TERM,
      source: DEFAULT_SOURCE,
      apiKey: apiKey || undefined,
      downloadFiles: false,
      forceDownload: false,
      recomputeFromCache: false,
      refresh: false,
      isAdminRequest: false,
      requestedDownloadFiles: false,
      requestedRecomputeFromCache: false,
    };
    const payload = await warmWorkbenchLandingCache({
      metricsCache,
      metricsInflight,
      loadSyncModule,
      params,
    });
    if (!payload.rebuilt) return; // nothing changed since the last build
    logger.info('Workbench landing cache warmed', {
      trigger,
      rebuilt: payload.rebuilt,
      documents: payload?.bootstrap?.summary?.documents || 0,
      firstPage: payload?.documentPage?.documents?.length || 0,
      analyticsDocuments: payload?.analytics?.documents?.length || 0,
      visualizationsDocuments: payload?.visualizations?.documents?.length || 0,
    });
  };
  // Readiness is a single count, so it is settled before the first warmup: the
  // landing payloads are then built once per boot, from the projection. Only a
  // boot that has to backfill builds them twice (json_each fallback first).
  const warmAndLogFailure = (trigger) => warmWorkbenchCache(trigger).catch((e) => {
    logger.warn('Workbench landing cache warmup failed', { trigger, error: e.message });
  });
  initDocumentTermsReadiness()
    .catch((e) => logger.warn('document_terms readiness check failed', { error: e.message }))
    .then(async () => {
      const startupWarmup = warmAndLogFailure('startup');
      if (!isDocumentTermsReady()) {
        await runDocumentTermsBackfillOnce();
        await startupWarmup;
        await warmAndLogFailure('post-projection');
      }
      logger.info('document_terms projection ready');
    })
    .catch((e) => logger.warn('document_terms backfill failed; using json_each fallback', { error: e.message }));

  // The covering indexes on documents are built in the background, never in the
  // boot path: a cold build can hold the write lock past Turso's transaction limit.
  stopDocumentsIndexMigration = scheduleDocumentServingIndexes({
    delayMs: DOCUMENTS_INDEX_MIGRATION_DELAY_MS, retryMs: DOCUMENTS_INDEX_MIGRATION_RETRY_MS,
  });

  const workbenchCacheWarmupTimer = setInterval(() => warmAndLogFailure('scheduled'), WORKBENCH_CACHE_REFRESH_MS);
  stopWorkbenchCacheWarmup = () => clearInterval(workbenchCacheWarmupTimer);

  // Singleton collisions write a durable reconciliation request. Polling from
  // the long-lived web process guarantees a fresh pass starts after the active
  // worker releases its lease, including when that worker runs on Fly.
  const dispatchFollowups = () => dispatchAdminJobFollowups().catch((error) => {
    logger.error('Admin job follow-up dispatch failed', { error: error?.message || String(error) });
  });
  dispatchFollowups();
  const followupTimer = setInterval(dispatchFollowups, ADMIN_JOB_FOLLOWUP_INTERVAL_MS);
  stopAdminJobFollowupDispatcher = () => clearInterval(followupTimer);

  if (CONCEPT_REBUILD_NIGHTLY_ENABLED) {
    stopDailyConceptScheduler = scheduleDailyConceptRebuildJob();
    logger.info('Scheduled daily concept rebuild job', { hourLocal: DAILY_CONCEPT_REBUILD_HOUR_LOCAL });
  }
  if (CITATION_SCAN_NIGHTLY_ENABLED) {
    stopDailyCitationScanScheduler = scheduleDailyCitationScanJob();
    logger.info('Scheduled daily citation scan job', { hourLocal: CITATION_SCAN_NIGHTLY_HOUR_LOCAL });
  }
  const conceptStatus = await getConceptPipelineStatus();
  if (!conceptStatus?.lastSuccessAt) {
    startConceptRebuildJob('startup').catch((error) => {
      logger.error('Startup concept rebuild job failed to start', { error: error?.message || String(error) });
    });
  }

  // Graceful shutdown helper
  let isShuttingDown = false;
  async function gracefulShutdown(signal) {
    if (isShuttingDown) return;
    isShuttingDown = true;
    logger.info(`Server shutting down due to ${signal}...`);
    
    if (stopDailyConceptScheduler) {
      stopDailyConceptScheduler();
      stopDailyConceptScheduler = null;
    }
    if (stopDailyCitationScanScheduler) {
      stopDailyCitationScanScheduler();
      stopDailyCitationScanScheduler = null;
    }
    if (stopWorkbenchCacheWarmup) {
      stopWorkbenchCacheWarmup();
      stopWorkbenchCacheWarmup = null;
    }
    if (stopDocumentsIndexMigration) {
      stopDocumentsIndexMigration();
      stopDocumentsIndexMigration = null;
    }
    if (stopAdminJobFollowupDispatcher) {
      stopAdminJobFollowupDispatcher();
      stopAdminJobFollowupDispatcher = null;
    }
    
    server.close(() => {
      logger.info('HTTP server closed.');
    });

    try {
      await closeDb();
      logger.info('Database connection closed.');
    } catch (e) {
      logger.error('Failed to close database during shutdown', { error: e.message });
    }
    
    process.exit(0);
  }

  process.on('SIGTERM', () => gracefulShutdown('SIGTERM'));
  process.on('SIGINT', () => gracefulShutdown('SIGINT'));

  process.on('uncaughtException', async (error) => {
    logger.error('Uncaught Exception', { error: error.message, stack: error.stack });
    try {
      await closeDb();
    } catch (_) {}
    process.exit(1);
  });

  process.on('unhandledRejection', async (reason) => {
    const message = reason instanceof Error ? reason.message : String(reason);
    const stack = reason instanceof Error ? reason.stack : undefined;
    logger.error('Unhandled Rejection', { message, stack });
    try {
      await closeDb();
    } catch (_) {}
    process.exit(1);
  });

  return server;
}

const isNodeTest = Boolean(process.env.NODE_TEST_CONTEXT) || process.argv.some((arg) => /(?:^|\/)test\/.*\.test\.js$/.test(arg));

if (process.env.npm_lifecycle_event !== 'test' && !isNodeTest && process.argv[1] === fileURLToPath(import.meta.url)) {
  start();
}
