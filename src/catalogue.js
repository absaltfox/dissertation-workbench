import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { logger } from './logger.js';
import {
  clearCatalogueLookupStatsCache, listPendingLookupIds, loadPendingLookups, saveCatalogueLookup,
} from './db.js';
import { buildPqfQuery } from './catalogueQuery.js';
import {
  CATALOGUE_LOOKUP_BATCH_SIZE,
  YAZ_CLIENT_BATCH_BASE_TIMEOUT_MS,
  YAZ_CLIENT_BATCH_ITEM_TIMEOUT_MS,
  YAZ_CLIENT_TIMEOUT_MS,
} from './config.js';
import { terminateChild } from './services/workerLifecycle.js';

const execFileAsync = promisify(execFile);

const Z3950_HOST = 'ils.library.ubc.ca';
const Z3950_PORT = 7090;
const Z3950_DB = 'VOYAGER';

let hasYazClient;

export class CatalogueLookupCancelledError extends Error {
  constructor(message = 'Catalogue lookup cancelled') {
    super(message);
    this.name = 'CatalogueLookupCancelledError';
    this.code = 'CATALOGUE_LOOKUP_CANCELLED';
  }
}

export function isCatalogueLookupCancelledError(error) {
  return error?.code === 'CATALOGUE_LOOKUP_CANCELLED' || error?.name === 'AbortError';
}

function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw new CatalogueLookupCancelledError();
  }
}

function makeYazTimeoutError() {
  const error = new Error('yaz-client timed out');
  error.code = 'YAZ_TIMEOUT';
  error.transient = true;
  return error;
}

// --- APA citation parsing ---

/**
 * Extract a searchable author surname and title from an APA-style citation.
 * Returns { author: string|null, title: string|null }.
 */
export function extractSearchTerms(citationText, structuredFields) {
  // If GROBID provided structured fields, use them directly
  if (structuredFields?.title) {
    return {
      author: structuredFields.author ? extractAuthorSurname(structuredFields.author) : null,
      title: cleanTitle(structuredFields.title),
    };
  }

  if (!citationText || typeof citationText !== 'string') {
    return { author: null, title: null };
  }

  let text = citationText.trim();

  // Strip leading numbered-reference markers: "[1]", "[23]", etc.
  text = text.replace(/^\[\d+\]\s*/, '');

  // Normalize OCR-spaced digits inside parentheses: "( 1 9 8 1 )" → "(1981)".
  // Older scanned PDFs frequently have spaces between individual digit characters.
  text = text.replace(/\(\s*(\d)\s+(\d)\s+(\d)\s+(\d)\s*([a-z]?)\s*\)/gi,
    (_, a, b, c, d, s) => `(${a}${b}${c}${d}${s})`);

  // Detect APA vs Chicago: APA has "(YYYY)." early after the author segment,
  // typically as the 2nd or 3rd element. Chicago puts the year at the end or
  // uses quoted titles. Heuristic: if the text has a quoted title before any
  // parenthesized year, prefer Chicago.
  const yearParenIdx = text.search(/\(\d{4}/);
  const quoteIdx = text.search(/[""\u201c]/);
  const useChicagoFirst = quoteIdx !== -1 && (yearParenIdx === -1 || quoteIdx < yearParenIdx);

  if (useChicagoFirst) {
    const chicagoResult = extractChicago(text);
    if (chicagoResult.title) return chicagoResult;
    return extractApa(text);
  }

  // Try APA style first: Author. (Year). Title.
  const apaResult = extractApa(text);
  if (apaResult.title) return apaResult;

  // Fall back to Chicago/Turabian style
  return extractChicago(text);
}

function extractAuthorSurname(beforeTitle) {
  if (!beforeTitle) return null;
  const firstComma = beforeTitle.indexOf(',');
  let author;
  if (firstComma > 0) {
    author = beforeTitle.slice(0, firstComma).trim();
  } else {
    author = beforeTitle.replace(/\.\s*$/, '').trim();
  }
  author = author.replace(/[.,;&]+$/, '').trim();
  return (author && author.length >= 2) ? author : null;
}

function cleanTitle(raw) {
  if (!raw) return null;
  let title = raw.replace(/[*_""]/g, '').trim();
  // Remove trailing punctuation
  title = title.replace(/[.,;:]+$/, '').trim();
  if (!title || title.length < 3) return null;

  // Strip leading editor/translator markers left by extractChicago's part-splitting:
  // "(Ed.) Democracy and difference" → "Democracy and difference"
  title = title.replace(/^\s*\(\s*(?:Ed|Eds|ed|eds)\.?\s*\)\s*/i, '').trim();

  // Strip leading bare year (or year+letter suffix) from Chicago-style citations:
  // "1982 The Paideia Proposal" → "The Paideia Proposal"
  // "1976a Educational Policy" → "Educational Policy"
  title = title.replace(/^\d{4}[a-z]?\s+/, '').trim();

  // Reject a string that IS nothing but a bare year (e.g. "1976a" from a split path)
  if (/^\d{4}[a-z]?$/.test(title)) return null;

  if (!title || title.length < 3) return null;

  // Truncate at colon/subtitle — the main title is more reliable for catalogue matching
  if (title.includes(':')) {
    const mainTitle = title.slice(0, title.indexOf(':')).trim();
    if (mainTitle.length >= 8) title = mainTitle;
  }

  // Truncate very long titles
  if (title.length > 80) {
    title = title.slice(0, 80).replace(/\s+\S*$/, '').trim();
  }

  return title || null;
}

function extractApa(text) {
  // Find the first parenthesized group containing a 4-digit year
  const yearParenMatch = text.match(/\((\d{4}[^)]*)\)/);
  if (!yearParenMatch) return { author: null, title: null };

  const beforeYear = text.slice(0, yearParenMatch.index).trim();
  const author = extractAuthorSurname(beforeYear);

  // Title: text after "(YYYY...)." up to the next sentence-ending period
  const afterYearIdx = yearParenMatch.index + yearParenMatch[0].length;
  let afterYear = text.slice(afterYearIdx).replace(/^\.\s*/, '').trim();

  // Strip translator/edition preambles before the title:
  // "(trans. H. Gray). What is the cinema?" → "What is the cinema?"
  // "(2nd ed.). Principles of..."           → "Principles of..."
  afterYear = afterYear.replace(/^\([^)]{0,60}(?:trans|ed\.?|rev\.?|abridged)[^)]*\)\s*\.?\s*/i, '').trim();

  if (!afterYear) return { author, title: null };

  let titleEnd = -1;
  for (let i = 0; i < afterYear.length; i++) {
    if (afterYear[i] === '.') {
      if (i > 0 && /^[A-Z]$/.test(afterYear[i - 1]) && (i < 2 || /[\s,]/.test(afterYear[i - 2]))) continue;
      const before = afterYear.slice(Math.max(0, i - 4), i).toLowerCase();
      if (/(?:^|\s)(ed|vol|pp|no|dr|st|jr|sr|vs|etc|rev)$/i.test(before)) continue;
      titleEnd = i;
      break;
    }
  }

  const rawTitle = titleEnd > 0 ? afterYear.slice(0, titleEnd) : afterYear;
  return { author, title: cleanTitle(rawTitle) };
}

function extractChicago(text) {
  // Chicago style: Author. "Title." Source. -or- Author. Title. Place: Publisher, Year.
  // First, try quoted title: Author. "Title."
  const quotedMatch = text.match(/^(.+?)\.\s+[""\u201c](.+?)[""\u201d]/);
  if (quotedMatch) {
    const author = extractAuthorSurname(quotedMatch[1].trim());
    const title = cleanTitle(quotedMatch[2]);
    if (title) return { author, title };
  }

  // Bare-year format: "Author YYYY Title" or "Author. YYYY Title" or "Author. YYYYa. Title"
  // Many Chicago/Turabian citations place the year unparenthesized after the author.
  // Scan for the first bare 4-digit year and split on it.
  // Allow an optional period between the year/letter-suffix and the title word.
  const bareYearMatch = text.match(/\b(1[89]\d\d|20\d\d)[a-z]?\.?\s+([A-Z(].{5,})/);
  if (bareYearMatch) {
    const beforeYear = text.slice(0, bareYearMatch.index).replace(/[.\s]+$/, '');
    const author = extractAuthorSurname(beforeYear) || null;
    // Truncate the captured tail at the first sentence-ending period so we don't
    // drag in the publisher/place/edition that follows the title sentence.
    let rawTitle = bareYearMatch[2];
    const sentenceEnd = rawTitle.search(/\.\s+[A-Z]/);
    if (sentenceEnd > 5) rawTitle = rawTitle.slice(0, sentenceEnd);
    const title = cleanTitle(rawTitle);
    if (title) return { author, title };
  }

  // Institution-authored or title-only entries (e.g. after stripping "[1]"):
  // if the text has no comma in the first 20 chars it's unlikely to be "Last, First. Title."
  // — treat the first sentence directly as the title with no author.
  // Check this BEFORE the split loop so we don't mis-assign a city as the title.
  const firstSentence = text.split(/\.\s+/)[0].trim();
  if (firstSentence.length >= 20 && !/,/.test(firstSentence.slice(0, 20))) {
    const title = cleanTitle(firstSentence);
    if (title) return { author: null, title };
  }

  // Unquoted Chicago: Author. Title. (split on sentence-ending periods)
  // Pattern: "Lastname, Firstname. Title of Work. ..."
  const parts = text.split(/\.\s+/);
  if (parts.length >= 2) {
    // First part(s) are author, next part is likely the title
    const authorPart = parts[0].trim();
    const author = extractAuthorSurname(authorPart);

    // Skip parts that are continuations of the author list rather than titles:
    // "& Surname", "and Firstname", "6c X" (OCR garble of &), "with X".
    // Do NOT skip year-prefixed parts — cleanTitle strips leading years.
    const isAuthorContinuation = (s) =>
      /^(?:[&]|and |6c |with )\s*[A-Z]/i.test(s.trim());

    // If first part looks like a name, scan subsequent parts for a real title
    if (author) {
      for (let i = 1; i < Math.min(parts.length, 5); i++) {
        const candidate = parts[i].trim();
        if (!candidate || candidate.length < 5) continue;
        if (isAuthorContinuation(candidate)) continue;
        const title = cleanTitle(candidate);
        if (title) return { author, title };
      }
    }
  }

  return { author: null, title: null };
}

// --- yaz-client availability ---

export async function checkYazAvailability() {
  if (hasYazClient !== undefined) return hasYazClient;
  try {
    await execFileAsync('yaz-client', ['-V']);
    hasYazClient = true;
    logger.info('yaz-client is available for catalogue lookups');
  } catch {
    hasYazClient = false;
    logger.warn('yaz-client not found — catalogue lookups will be unavailable');
  }
  return hasYazClient;
}

// --- Single citation lookup ---

function parseHitsFromOutput(stdout) {
  const match = String(stdout).match(/Number of hits:\s*(\d+)/);
  return match ? Number(match[1]) : null;
}

function parseBibIdFromOutput(stdout) {
  const match = String(stdout).match(/^001\s+(\d+)/m);
  return match ? match[1] : null;
}

export function runYazClient(commands, {
  timeoutMs = YAZ_CLIENT_TIMEOUT_MS,
  signal,
  spawnProcess = spawn,
  terminationGraceMs = 3_000,
  terminationForceWaitMs,
  terminate = terminateChild,
} = {}) {
  return new Promise((resolve, reject) => {
    try {
      throwIfAborted(signal);
    } catch (error) {
      reject(error);
      return;
    }

    const child = spawnProcess('yaz-client', [], { stdio: ['pipe', 'pipe', 'pipe'] });
    const chunks = [];
    let size = 0;
    const maxBuffer = 512 * 1024;
    let settled = false;

    const finish = (error, stdout = '') => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener?.('abort', onAbort);
      if (error) reject(error);
      else resolve(stdout);
    };

    let termination = null;
    const stopChild = () => {
      if (!termination) {
        termination = Promise.resolve(terminate(child, {
          graceMs: terminationGraceMs,
          ...(terminationForceWaitMs == null ? {} : { forceWaitMs: terminationForceWaitMs }),
        })).catch((error) => {
          logger.warn(`Could not terminate yaz-client: ${error?.message || String(error)}`);
        });
      }
      return termination;
    };

    const onAbort = () => {
      void stopChild();
      finish(new CatalogueLookupCancelledError());
    };

    const timer = setTimeout(() => {
      void stopChild();
      finish(makeYazTimeoutError());
    }, timeoutMs);
    timer.unref();
    signal?.addEventListener?.('abort', onAbort, { once: true });

    child.stdout.on('data', (chunk) => {
      size += chunk.length;
      if (size <= maxBuffer) chunks.push(chunk);
    });

    child.on('close', () => {
      const stdout = Buffer.concat(chunks).toString('utf-8');
      // yaz-client exits non-zero even on success, so ignore exit code
      // and just check if we got parseable output
      finish(null, stdout);
    });

    child.on('error', (err) => {
      err.transient = true;
      finish(err);
    });

    try {
      child.stdin.write(commands);
      child.stdin.end();
    } catch (error) {
      error.transient = true;
      finish(error);
    }
  });
}

export async function lookupCitation(citationText, { signal, runClient = runYazClient } = {}) {
  throwIfAborted(signal);
  const { author, title } = extractSearchTerms(citationText);

  if (!title) {
    return { found: null, hits: null, author, title, skipped: true };
  }

  if (!(await checkYazAvailability())) {
    return { found: null, hits: null, author, title, skipped: true, error: 'yaz-client not available' };
  }

  const query = buildPqfQuery(author, title);
  if (!query) {
    return { found: null, hits: null, author, title, skipped: true };
  }

  const commands = [
    `open ${Z3950_HOST}:${Z3950_PORT}/${Z3950_DB}`,
    `f ${query}`,
    'show 1',
    'quit'
  ].join('\n') + '\n';

  try {
    const stdout = await runClient(commands, { timeoutMs: YAZ_CLIENT_TIMEOUT_MS, signal });

    const hits = parseHitsFromOutput(stdout);
    if (hits === null) {
      return { found: null, hits: null, author, title, error: 'Could not parse yaz-client output' };
    }

    const bibId = hits > 0 ? parseBibIdFromOutput(stdout) : null;
    return { found: hits > 0, hits, author, title, bibId };
  } catch (err) {
    if (isCatalogueLookupCancelledError(err)) throw err;
    logger.warn('yaz-client lookup failed', { author, title, error: err.message });
    return { found: null, hits: null, author, title, error: err.message, transient: Boolean(err.transient || err.code === 'YAZ_TIMEOUT') };
  }
}

// --- Batch lookup ---

export async function lookupCitationBatch(citationTexts, {
  onProgress,
  structuredFieldsList,
  signal,
  batchSize = CATALOGUE_LOOKUP_BATCH_SIZE,
  isYazAvailable = checkYazAvailability,
  runClient = runYazClient,
} = {}) {
  throwIfAborted(signal);
  const effectiveBatchSize = Math.max(1, Number(batchSize) || CATALOGUE_LOOKUP_BATCH_SIZE);
  if (!(await isYazAvailable())) {
    return citationTexts.map((text, idx) => {
      const { author, title } = extractSearchTerms(text, structuredFieldsList?.[idx]);
      return { found: null, hits: null, author, title, skipped: true, error: 'yaz-client not available' };
    });
  }

  // Pre-extract search terms for all citations
  const items = citationTexts.map((text, idx) => ({
    idx,
    text,
    ...extractSearchTerms(text, structuredFieldsList?.[idx]),
  }));

  const results = new Array(items.length);

  // Split into items with valid queries and those to skip
  const queryable = [];
  for (const item of items) {
    const query = buildPqfQuery(item.author, item.title);
    if (query) {
      queryable.push({ ...item, query });
    } else {
      results[item.idx] = { found: null, hits: null, author: item.author, title: item.title, skipped: true };
    }
  }

  // Process queryable items in batches via single yaz-client sessions
  for (let batchStart = 0; batchStart < queryable.length; batchStart += effectiveBatchSize) {
    throwIfAborted(signal);
    const batch = queryable.slice(batchStart, batchStart + effectiveBatchSize);

    const commandLines = [`open ${Z3950_HOST}:${Z3950_PORT}/${Z3950_DB}`];
    for (const item of batch) {
      commandLines.push(`f ${item.query}`);
      commandLines.push('show 1');
    }
    commandLines.push('quit');

    const commands = commandLines.join('\n') + '\n';

    try {
      const stdout = await runClient(commands, {
        timeoutMs: YAZ_CLIENT_BATCH_BASE_TIMEOUT_MS + batch.length * YAZ_CLIENT_BATCH_ITEM_TIMEOUT_MS,
        signal,
      });

      // Split stdout into blocks. Each block starts with a search command execution.
      // yaz-client echoes command lines preceded by a prompt (usually "Z> ").
      const blocks = stdout.split(/Z>\s*f\b/i);
      const canUseBlockParsing = blocks.length >= batch.length + 1;

      if (canUseBlockParsing) {
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          const block = blocks[i + 1] || '';
          const hitsMatch = block.match(/Number of hits:\s*(\d+)/i);

          if (hitsMatch) {
            const hits = Number(hitsMatch[1]);
            let bibId = null;
            if (hits > 0) {
              const bibMatch = block.match(/^001\s+(\d+)/m);
              if (bibMatch) {
                bibId = bibMatch[1];
              }
            }
            results[item.idx] = { found: hits > 0, hits, author: item.author, title: item.title, bibId };
          } else {
            results[item.idx] = { found: null, hits: null, author: item.author, title: item.title, error: 'Missing hits in batch output block' };
          }

          if (onProgress) {
            const completed = items.filter((_, j) => results[j] !== undefined).length;
            await onProgress(completed, items.length);
          }
        }
      } else {
        // Fallback to global regex matching if prompts are missing or mismatched
        const hitsMatches = [...String(stdout).matchAll(/Number of hits:\s*(\d+)/g)];
        const bibIdMatches = [...String(stdout).matchAll(/^001\s+(\d+)/gm)];

        let bibIdx = 0;
        for (let i = 0; i < batch.length; i++) {
          const item = batch[i];
          if (i < hitsMatches.length) {
            const hits = Number(hitsMatches[i][1]);
            let bibId = null;
            if (hits > 0 && bibIdx < bibIdMatches.length) {
              bibId = bibIdMatches[bibIdx][1];
              bibIdx++;
            }
            results[item.idx] = { found: hits > 0, hits, author: item.author, title: item.title, bibId };
          } else {
            results[item.idx] = { found: null, hits: null, author: item.author, title: item.title, error: 'Missing hits in batch output' };
          }

          if (onProgress) {
            const completed = items.filter((_, j) => results[j] !== undefined).length;
            await onProgress(completed, items.length);
          }
        }
      }
    } catch (err) {
      if (isCatalogueLookupCancelledError(err)) throw err;
      logger.warn('yaz-client batch lookup failed', { batchSize: batch.length, error: err.message });
      for (const item of batch) {
        if (results[item.idx] === undefined) {
          results[item.idx] = {
            found: null,
            hits: null,
            author: item.author,
            title: item.title,
            error: err.message,
            transient: true,
          };
        }
      }
    }
  }

  // Report final progress for skipped items
  if (onProgress) {
    await onProgress(items.length, items.length);
  }

  return results;
}

// --- Automatic pending-lookup runner ---

/**
 * Look up all citations that have no catalogue_lookups entry yet.
 * Processes in pages of `pageSize` to bound memory and provide progress logging.
 * The pending list is ranked once and worked through page by page; it is only
 * read again once it is used up, to pick up citations added during the run.
 * Returns summary stats { processed, found, notFound, skipped }.
 */
export async function runPendingCatalogueLookups(options = {}) {
  try {
    return await runPendingCatalogueLookupsPages(options);
  } finally {
    // The admin stats memoize the pending count; a run (even an aborted one)
    // changes it, so the next poll must recompute.
    clearCatalogueLookupStatsCache();
  }
}

async function runPendingCatalogueLookupsPages({
  pageSize = 200,
  queueSize = 50_000,
  scope = null,
  signal,
  lookupBatch = lookupCitationBatch,
  isYazAvailable = checkYazAvailability,
  onProgress,
} = {}) {
  throwIfAborted(signal);
  if (!(await isYazAvailable())) {
    logger.warn('Skipping automatic catalogue lookups — yaz-client not available');
    const stats = { processed: 0, found: 0, notFound: 0, skipped: 0, failed: 0 };
    await onProgress?.({ phase: 'complete', stats, detail: 'yaz-client not available' });
    return stats;
  }

  let totalProcessed = 0;
  let totalFound = 0;
  let totalNotFound = 0;
  let totalSkipped = 0;
  let totalFailed = 0;
  let pageNumber = 0;

  const currentStats = () => ({
    processed: totalProcessed,
    found: totalFound,
    notFound: totalNotFound,
    skipped: totalSkipped,
    failed: totalFailed,
  });

  const pendingScope = { syncKey: scope?.syncKey || null, filters: scope?.filters || scope || {} };
  const listed = new Set();
  let queue = [];
  let next = 0;
  // A list shorter than one page is the whole backlog, so it is not read again.
  let mayHaveMore = true;

  // Process in pages until no pending citations remain
  while (true) {
    throwIfAborted(signal);
    if (next >= queue.length) {
      if (!mayHaveMore) break;
      const ids = await listPendingLookupIds({ limit: queueSize, ...pendingScope });
      mayHaveMore = ids.length >= pageSize;
      // One attempt per citation per run, even if its result left it pending.
      queue = ids.filter((id) => !listed.has(id));
      next = 0;
      if (!queue.length) break;
      for (const id of queue) listed.add(id);
    }
    const pageIds = queue.slice(next, next + pageSize);
    next += pageSize;
    const pending = await loadPendingLookups(pageIds, pendingScope);
    if (!pending.length) continue; // handled or removed since the list was read
    pageNumber += 1;
    await onProgress?.({
      phase: 'lookup',
      page: pageNumber,
      pageSize,
      pageTotal: pending.length,
      pageProcessed: 0,
      stats: currentStats(),
      detail: `Looking up ${pending.length} pending citation${pending.length === 1 ? '' : 's'}`,
    });

    const texts = pending.map((row) => row.citation_text);
    const structuredFieldsList = pending.map((row) => ({
      author: row.author || null,
      title: row.title || null,
      year: row.year || null,
      source: row.source || null,
    }));
    const results = await lookupBatch(texts, {
      structuredFieldsList,
      signal,
      onProgress: async (pageProcessed, pageTotal) => {
        await onProgress?.({
          phase: 'lookup',
          page: pageNumber,
          pageSize,
          pageTotal,
          pageProcessed,
          stats: currentStats(),
          detail: `Looked up ${pageProcessed} of ${pageTotal} citation${pageTotal === 1 ? '' : 's'} in current batch`,
        });
      },
    });

    let pageFailed = 0;
    for (let i = 0; i < pending.length; i++) {
      throwIfAborted(signal);
      const result = results[i];
      if (!result || result.transient) {
        totalFailed++;
        pageFailed++;
        continue;
      }
      if (result.error) {
        // Permanent failure (unparseable output, bad query): record hits = -1 so
        // this citation leaves the pending queue instead of being retried forever.
        await saveCatalogueLookup(pending[i].id, {
          hits: -1,
          queryAuthor: result.author,
          queryTitle: result.title,
          bibId: null,
        });
        totalFailed++;
        continue;
      }
      await saveCatalogueLookup(pending[i].id, {
        hits: result.hits,
        queryAuthor: result.author,
        queryTitle: result.title,
        bibId: result.bibId,
      });
      if (result.found === true) totalFound++;
      else if (result.found === false) totalNotFound++;
      else totalSkipped++;
    }

    totalProcessed = totalFound + totalNotFound + totalSkipped + totalFailed;
    logger.info('Catalogue lookup progress', {
      processed: totalProcessed,
      found: totalFound,
      notFound: totalNotFound,
      skipped: totalSkipped,
      failed: totalFailed,
    });

    await onProgress?.({
      phase: 'page_complete',
      page: pageNumber,
      pageSize,
      pageTotal: pending.length,
      pageProcessed: pending.length,
      stats: currentStats(),
      detail: `Completed catalogue lookup batch ${pageNumber}`,
    });

    // A transient failure (server unreachable) ends the run; the rest stays pending.
    if (pageFailed > 0) break;
  }

  if (totalProcessed > 0) {
    logger.info('Catalogue lookups complete', {
      processed: totalProcessed,
      found: totalFound,
      notFound: totalNotFound,
      skipped: totalSkipped,
      failed: totalFailed,
    });
  }

  const stats = currentStats();
  await onProgress?.({ phase: 'complete', stats, detail: 'Catalogue lookups complete' });
  return stats;
}
