import { Router } from 'express';
import {
  deleteFileMetric, getCatalogueLookupStats,
  getFileMetricsStats, listFileMetrics, listPendingLookups, listRecentRuns,
  loadDocumentMetadata, hasRunningAdminJob
} from '../db.js';
import { deleteCachedPdf } from '../pdf.js';
import { getConceptPipelineStatus } from '../conceptsPipeline.js';
import { extractSearchTerms, runPendingCatalogueLookups } from '../catalogue.js';
import { getConfiguredApiKey } from '../secrets.js';
import { parseBooleanParam, parseNumberParam } from '../validate.js';
import { asyncHandler, getQueryValue } from '../middleware/http.js';
import { createAndStartAdminWorkerJob } from '../services/adminWorker.js';

/**
 * Creates admin operational endpoints for sync, cache, catalogue, and reparsing.
 *
 * Mounted behind admin auth and CSRF protection. Most mutating operations clear
 * the in-memory metrics cache because file metrics, parsed citations, or source
 * document metadata may have changed.
 */
export function createAdminOperationsRouter({ loadSyncModule, clearMetricsCache }) {
  const router = Router();

  router.get('/documents/sync/status', asyncHandler(async (req, res) => {
    const hasSourceParams = ['index', 'query', 'term', 'source', 'maxRecords', 'pageSize', 'scanLimit']
      .some((key) => Object.prototype.hasOwnProperty.call(req.query, key));
    const { getDocumentSyncStatus, getSyncKeyForOptions } = await loadSyncModule();
    if (!hasSourceParams) {
      res.status(200).json({ status: await getDocumentSyncStatus() });
      return;
    }
    const options = {
      index: getQueryValue(req, 'index'),
      query: getQueryValue(req, 'query'),
      term: getQueryValue(req, 'term'),
      source: getQueryValue(req, 'source'),
      maxRecords: getQueryValue(req, 'maxRecords'),
      pageSize: getQueryValue(req, 'pageSize'),
      scanLimit: getQueryValue(req, 'scanLimit'),
      apiKey: await getConfiguredApiKey(),
    };
    res.status(200).json({ status: await getDocumentSyncStatus(getSyncKeyForOptions(options)) });
  }));

  router.post('/documents/sync', asyncHandler(async (req, res) => {
    const body = req.body || {};
    const options = {
      index: body.index ?? getQueryValue(req, 'index'),
      query: body.query ?? getQueryValue(req, 'query'),
      term: body.term ?? getQueryValue(req, 'term'),
      source: body.source ?? getQueryValue(req, 'source'),
      maxRecords: body.maxRecords ?? getQueryValue(req, 'maxRecords'),
      syncMaxRecords: body.syncMaxRecords ?? body.scanLimit ?? getQueryValue(req, 'scanLimit'),
      pageSize: body.pageSize ?? getQueryValue(req, 'pageSize'),
      scanLimit: body.scanLimit ?? getQueryValue(req, 'scanLimit'),
      downloadFiles: parseBooleanParam(body.downloadFiles ?? getQueryValue(req, 'downloadFiles'), true),
      apiKey: await getConfiguredApiKey(),
    };
    const runningId = await hasRunningAdminJob('document_sync');
    if (runningId) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: runningId });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'document_sync',
      label: 'Open Collections Metadata Sync',
      params: { options },
    });
    clearMetricsCache();
    const { getDocumentSyncStatus } = await loadSyncModule();
    res.status(202).json({ ok: true, started: true, ...result, status: await getDocumentSyncStatus() });
  }));

  router.get('/concepts/status', asyncHandler(async (_req, res) => {
    const status = await getConceptPipelineStatus();
    res.status(200).json({ status });
  }));

  router.post('/concepts/rebuild', asyncHandler(async (req, res) => {
    const runningId = await hasRunningAdminJob('concept_rebuild');
    if (runningId) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: runningId });
      return;
    }
    const parseOptionalYear = (value) => {
      if (value === undefined || value === null || String(value).trim() === '') return null;
      const year = Number(value);
      return Number.isInteger(year) && year >= 1000 && year <= 3000 ? year : Number.NaN;
    };
    const yearFrom = parseOptionalYear(req.body?.yearFrom);
    const yearTo = parseOptionalYear(req.body?.yearTo);
    if (Number.isNaN(yearFrom) || Number.isNaN(yearTo) || (yearFrom && yearTo && yearFrom > yearTo)) {
      res.status(400).json({ error: 'yearFrom/yearTo must be valid years and yearFrom cannot exceed yearTo.' });
      return;
    }
    const requestedScope = {
      syncKey: String(req.body?.syncKey || '').trim().slice(0, 2000),
      degree: String(req.body?.degree || '').trim().slice(0, 250),
      program: String(req.body?.program || '').trim().slice(0, 250),
      affiliation: String(req.body?.affiliation || '').trim().slice(0, 250),
      yearFrom,
      yearTo,
    };
    const scope = Object.fromEntries(Object.entries(requestedScope).filter(([, value]) => value !== '' && value !== null));
    const result = await createAndStartAdminWorkerJob({
      type: 'concept_rebuild',
      label: 'Incremental PatternRank Partition',
      params: {
        method: 'patternrank_incremental',
        scope: Object.keys(scope).length ? scope : null,
        priority: Math.max(-1000, Math.min(1000, Number(req.body?.priority) || 0)),
        force: req.body?.force === true,
      },
      singleInstance: true,
    });
    if (result.alreadyRunning) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: result.jobId });
      return;
    }
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.post('/themes/recompute', asyncHandler(async (_req, res) => {
    const runningId = await hasRunningAdminJob('theme_recompute');
    if (runningId) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: runningId });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'theme_recompute',
      label: 'Stored Theme Recompute',
      params: { method: 'document_theme_terms' },
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.get('/catalogue-lookup/stats', asyncHandler(async (_req, res) => {
    const stats = await getCatalogueLookupStats();
    res.status(200).json({ stats });
  }));

  router.post('/catalogue-lookup', asyncHandler(async (req, res) => {
    const limit = parseNumberParam(getQueryValue(req, 'limit'), 100);
    const dryRun = parseBooleanParam(getQueryValue(req, 'dryRun'), false);

    if (dryRun) {
      const pending = await listPendingLookups(limit);
      if (!pending.length) {
        res.status(200).json({ ok: true, dryRun: true, total: 0, previews: [] });
        return;
      }
      const previews = pending.map((row) => ({
        citationId: row.id,
        citationText: row.citation_text,
        ...extractSearchTerms(row.citation_text),
      }));
      res.status(200).json({ ok: true, dryRun: true, total: previews.length, previews });
      return;
    }

    const stats = await runPendingCatalogueLookups({ pageSize: limit });
    clearMetricsCache(); // runs without a job, like the cache deletion below
    res.status(200).json({ ok: true, ...stats });
  }));

  router.get('/cache', asyncHandler(async (_req, res) => {
    res.status(200).json({ entries: await listFileMetrics() });
  }));

  router.get('/cache/stats', asyncHandler(async (_req, res) => {
    res.status(200).json({ stats: await getFileMetricsStats() });
  }));

  router.post('/cache/refresh', (_req, res) => {
    clearMetricsCache();
    res.status(200).json({ ok: true, message: 'In-memory cache cleared. Next query will re-fetch.' });
  });

  router.post('/cache/:docId/refresh', asyncHandler(async (req, res) => {
    const docId = req.params.docId;
    const doc = await loadDocumentMetadata(docId);
    if (!doc) {
      res.status(404).json({ error: 'Document not found in metadata store' });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'cache_refresh_doc',
      label: `Refresh PDF Analysis: ${doc.title || docId}`,
      params: { docId },
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.post('/cache/:docId/reanalyze', asyncHandler(async (req, res) => {
    const docId = req.params.docId;
    const doc = await loadDocumentMetadata(docId);
    if (!doc) {
      res.status(404).json({ error: 'Document not found in metadata store' });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'cache_reanalyze_doc',
      label: `Reanalyze Cached PDF Metrics: ${doc.title || docId}`,
      params: { docId },
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.post('/cache/:docId/citations/reextract', asyncHandler(async (req, res) => {
    const docId = req.params.docId;
    const doc = await loadDocumentMetadata(docId);
    if (!doc) {
      res.status(404).json({ error: 'Document not found in metadata store' });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'cache_reextract_citations_doc',
      label: `Re-extract Citations: ${doc.title || docId}`,
      params: { docId },
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.delete('/cache/:docId', asyncHandler(async (req, res) => {
    const docId = req.params.docId;
    await deleteCachedPdf(docId);
    await deleteFileMetric(docId);
    // No job records this change, so the cached payloads would not notice it.
    clearMetricsCache();
    res.status(200).json({ ok: true });
  }));

  router.post('/reparse-all', asyncHandler(async (_req, res) => {
    const runningId = await hasRunningAdminJob('reparse_all');
    if (runningId) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: runningId });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'reparse_all',
      label: 'Reparse Cached PDF Document Data',
      params: {},
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.post('/reparse-citations', asyncHandler(async (req, res) => {
    const runningId = await hasRunningAdminJob('reparse_citations');
    if (runningId) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: runningId });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'reparse_citations',
      label: 'Extract Pending Citations',
      params: {
        pageSize: Math.max(1, Math.min(250, Number(req.body?.pageSize) || 50)),
        maxDocuments: Math.max(1, Math.min(5000, Number(req.body?.maxDocuments) || 1000)),
        scope: {
          syncKey: String(req.body?.syncKey || '').trim().slice(0, 2000) || null,
          filters: {
            degree: String(req.body?.degree || '').trim().slice(0, 250),
            program: String(req.body?.program || '').trim().slice(0, 250),
            affiliation: String(req.body?.affiliation || '').trim().slice(0, 250),
          },
        },
      },
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.post('/reparse-committee', asyncHandler(async (req, res) => {
    const runningId = await hasRunningAdminJob('reparse_committee');
    if (runningId) {
      res.status(202).json({ ok: true, alreadyRunning: true, jobId: runningId });
      return;
    }
    const validation = buildCommitteeReparseParams(req.body);
    if (!validation.valid) {
      res.status(400).json({ error: 'Validation failed', errors: validation.errors });
      return;
    }
    const result = await createAndStartAdminWorkerJob({
      type: 'reparse_committee',
      label: 'Reparse Missing Committees',
      params: validation.params,
    });
    clearMetricsCache();
    res.status(202).json({ ok: true, started: true, ...result });
  }));

  router.get('/runs', asyncHandler(async (_req, res) => {
    const runs = await listRecentRuns(50);
    res.status(200).json({ runs });
  }));

  return router;
}

export function buildCommitteeReparseParams(input = {}) {
  const body = input && typeof input === 'object' && !Array.isArray(input) ? input : {};
  const errors = [];
  if (body.docIds != null && !Array.isArray(body.docIds)) {
    errors.push('docIds must be an array.');
  }
  const docIds = Array.isArray(body.docIds)
    ? Array.from(new Set(body.docIds.map((value) => String(value ?? '').trim()).filter(Boolean)))
    : [];
  if (docIds.length > 5000) errors.push('docIds must contain at most 5000 values.');
  if (docIds.some((value) => value.length > 500)) {
    errors.push('Each docId must be at most 500 characters.');
  }

  const ruleId = String(body.ruleId ?? '').trim();
  if (ruleId.length > 200) errors.push('ruleId must be at most 200 characters.');

  const rawMaxDocuments = body.maxDocuments;
  const maxDocuments = rawMaxDocuments == null || rawMaxDocuments === ''
    ? 1000
    : Number(rawMaxDocuments);
  if (!Number.isInteger(maxDocuments) || maxDocuments < 1 || maxDocuments > 5000) {
    errors.push('maxDocuments must be an integer between 1 and 5000.');
  }

  const rawDryRun = body.dryRun;
  const normalizedDryRun = rawDryRun == null || rawDryRun === ''
    ? false
    : parseBooleanParam(rawDryRun, null);
  if (normalizedDryRun == null) errors.push('dryRun must be a boolean.');

  return {
    valid: errors.length === 0,
    errors,
    params: {
      docIds: docIds.slice(0, 5000),
      ruleId: ruleId.slice(0, 200),
      dryRun: normalizedDryRun ?? false,
      maxDocuments: Number.isInteger(maxDocuments) ? Math.max(1, Math.min(5000, maxDocuments)) : 1000,
    },
  };
}
