/**
 * @fileoverview Catalog crawling functionality for STAC Index using Crawlee
 * Supports parallel crawling of multiple domains simultaneously
 * @module catalogs/catalog
 */

import { createHash } from 'node:crypto';
import { HttpCrawler, log as crawleeLog, Configuration } from 'crawlee';
import { handleCatalog, handleCollections, flushCollectionsToDb } from '../utils/handlers.js';
import { 
    groupByDomain, 
    executeWithConcurrency, 
    aggregateStats, 
    calculateRateLimits,
    logDomainStats 
} from '../utils/parallel.js';
import globalStats from '../utils/globalStats.js';
import { isShutdownRequested } from '../index.js';
import db from '../utils/db.js';
import { ItemDirectoryFilter } from '../utils/itemDirectoryFilter.js';

/**
 * Default number of handled requests after which a domain crawler is replaced by a fresh one
 * @type {number}
 */
const DEFAULT_ROUND_MAX_REQUESTS = 20000;

/**
 * Compact key for the set of URLs handled by a domain crawl (12 base64 chars = 72 bit hash).
 * Takes ~40 bytes per URL instead of the ~1-2 KB Crawlee keeps per handled request.
 * @param {string} url
 * @returns {string}
 */
function handledUrlKey(url) {
    return createHash('sha1').update(url).digest('base64').slice(0, 12);
}

/**
 * Heap and RSS of the process in MB, for the memory status lines in the log
 * @returns {string}
 */
function memoryStatus() {
    const { heapUsed, rss } = process.memoryUsage();
    return `heap ${Math.round(heapUsed / 1048576)} MB, rss ${Math.round(rss / 1048576)} MB`;
}

/**
 * Crawls all catalogs of one domain
 *
 * Large sources (e.g. aggregator catalogs with hundreds of thousands of child catalogs) are
 * crawled in rounds: a Crawlee request queue keeps every request it has ever handled in memory,
 * so one crawler per domain grows until the process runs out of heap. After
 * config.roundMaxRequests handled requests the crawler is dropped and a fresh one continues
 * from the DB queue (crawllog_collection), which holds every URL that is not processed yet.
 * URLs handled in earlier rounds are remembered as compact hashes so they are not crawled twice.
 * @async
 * @param {Array<Object>} catalogs - Array of catalog objects for this domain
 * @param {string} domain - The domain being crawled
 * @param {Object} config - Configuration object
 * @returns {Promise<Object>} Crawl results with collections and statistics
 */
async function crawlSingleDomain(catalogs, domain, config = {}) {
    const safeDomain = domain.replace(/[^a-zA-Z0-9]/g, '_');

    const timeoutSecs = config.timeout && config.timeout !== Infinity 
        ? Math.ceil(config.timeout / 1000) 
        : 60;
    
    // Calculate rate limits for this domain
    const rateLimits = calculateRateLimits(config.maxRequestsPerMinutePerDomain || 240);
    
    // Store results
    const results = {
        collections: [],
        catalogs: [],
        stats: {
            totalRequests: 0,
            successfulRequests: 0,
            failedRequests: 0,
            collectionsFound: 0,
            collectionsSaved: 0,
            collectionsFailed: 0,
            catalogsProcessed: 0,
            stacCompliant: 0,
            nonCompliant: 0
        }
    };

    const concurrency = config.maxConcurrencyPerDomain || 20;
    const roundMaxRequests = config.roundMaxRequests > 0 ? config.roundMaxRequests : DEFAULT_ROUND_MAX_REQUESTS;

    const DB_QUEUE_TARGET = 1000;
    const DB_QUEUE_LOW_WATERMARK = 100;
    const DB_QUEUE_BATCH_SIZE = 900;
    const domainCatalogIds = catalogs.map(catalog => catalog.crawllogCatalogId).filter(Boolean);
    // Root URLs of the sources of this domain: only there /collections is guessed (see handleCatalog)
    const sourceRootUrls = new Set(catalogs.map(catalog => catalog.url));

    // Items linked as rel="child" are recognized by directory and dropped without a request
    const itemFilter = new ItemDirectoryFilter();
    let currentCrawler = null;

    function queueEntryToRequest(item, idx) {
        return {
            url: item.url,
            label: getCatalogQueueLabel(item.url),
            userData: {
                depth: 0,
                catalogId: `queued-collection-${idx}`,
                catalogSlug: item.slug || null,
                crawllogCatalogId: item.crawllogCatalogId || null,
                isSourceRoot: sourceRootUrls.has(item.url)
            }
        };
    }

    // Report what a requested URL was: requests the URLs of its directory that waited for it,
    // or removes them from the DB queue if the directory holds Items
    async function resolveDirectory(url, kind, log) {
        const { release, drop } = itemFilter.resolve(url, kind);
        if (drop.length > 0) {
            try {
                await db.removeQueueEntriesByIds(drop.map(item => item.id));
            } catch (err) {
                log.warning(`[QUEUE] Failed to remove ${drop.length} Item URLs from DB queue: ${err.message}`);
            }
        }
        if (release.length > 0 && currentCrawler) {
            await currentCrawler.addRequests(release.map(queueEntryToRequest));
        }
    }

    function getCatalogQueueLabel(url) {
        if (typeof url === 'string' && /\/collections\/?$/.test(url)) {
            return 'COLLECTIONS';
        }
        return 'CATALOG';
    }

    // URLs handled (successfully or with retries exhausted) by this domain crawl, over all rounds
    const handledUrls = new Set();
    let roundHandled = 0;

    function markHandled(url) {
        handledUrls.add(handledUrlKey(url));
        roundHandled++;
    }

    // DB queue rows stay in crawllog_collection until they are processed (see
    // db.claimCollectionQueueBatch); this cursor keeps one round from claiming a row twice.
    // It starts at 0 in every round, so rows a stopped round did not get to are claimed again.
    let lastClaimedQueueId = 0;
    let queueRefill = null;

    function ensureDbQueueBuffer(crawler, log) {
        // Request handlers run concurrently: only one refill at a time
        if (!queueRefill) {
            queueRefill = refillFromDbQueue(crawler, log).finally(() => { queueRefill = null; });
        }
        return queueRefill;
    }

    async function refillFromDbQueue(crawler, log) {
        // getRequestQueue() creates the queue if needed: crawler.requestQueue only exists after
        // the first addRequests(), so without seeds (later rounds) nothing would be pulled
        const requestQueue = await crawler?.getRequestQueue?.();
        if (!requestQueue?.getInfo) return;

        const info = await requestQueue.getInfo();
        const pending = info?.pendingRequestCount ?? 0;

        if (pending > DB_QUEUE_LOW_WATERMARK) return;

        const toFetch = Math.min(DB_QUEUE_BATCH_SIZE, Math.max(DB_QUEUE_TARGET - pending, 0));
        if (toFetch <= 0) return;

        // Batches made up only of already handled URLs add nothing: keep claiming until
        // something was added or the DB queue of this domain is exhausted, otherwise the
        // crawler would stop with work left in the DB queue
        let added = 0;
        let skipped = 0;
        let skippedItems = 0;
        while (added === 0) {
            const batch = await db.claimCollectionQueueBatch({
                limit: toFetch,
                isApi: false,
                crawllogCatalogIds: domainCatalogIds.length > 0 ? domainCatalogIds : undefined,
                afterId: lastClaimedQueueId
            });
            if (batch.length === 0) break;
            lastClaimedQueueId = batch[batch.length - 1].id;

            // A URL handled in this domain crawl that shows up again (re-enqueued by another
            // parent, or left over because Crawlee dropped it as duplicate) is done: remove it
            const duplicates = batch.filter(item => handledUrls.has(handledUrlKey(item.url)));
            if (duplicates.length > 0) {
                skipped += duplicates.length;
                try {
                    await db.removeQueueEntriesByIds(duplicates.map(item => item.id));
                } catch (err) {
                    log.warning(`[QUEUE] Failed to remove ${duplicates.length} handled URLs from DB queue: ${err.message}`);
                }
            }

            // Items linked as children: only a few probes per directory are requested, the rest
            // waits for them (deferred) or is dropped once the directory is known to hold Items
            const toAdd = [];
            const itemIds = [];
            for (const item of batch) {
                if (handledUrls.has(handledUrlKey(item.url))) continue;
                const decision = sourceRootUrls.has(item.url) ? 'add' : itemFilter.admit(item);
                if (decision === 'add') toAdd.push(item);
                else if (decision === 'skip') itemIds.push(item.id);
            }
            if (itemIds.length > 0) {
                skippedItems += itemIds.length;
                try {
                    await db.removeQueueEntriesByIds(itemIds);
                } catch (err) {
                    log.warning(`[QUEUE] Failed to remove ${itemIds.length} Item URLs from DB queue: ${err.message}`);
                }
            }

            const requests = toAdd.map(queueEntryToRequest);

            if (requests.length > 0) {
                await crawler.addRequests(requests);
                added += requests.length;
            }
        }

        if (added > 0 || skipped > 0 || skippedItems > 0) {
            log.info(`[QUEUE] Pulled ${added} URLs from DB queue (pending: ${pending}, skipped ${skipped} already handled, ${skippedItems} Items, ${itemFilter.deferredCount} waiting for probes)`);
        }
    }

    // One fresh crawler (and with it a fresh in-memory request queue) per round. Own Crawlee
    // configuration per crawler: with the global configuration all crawlers of the process share
    // ONE default request queue, which remembers every URL ever handled.
    function createRoundCrawler(round) {
        const storageDir = `/tmp/crawlee-catalog-${safeDomain}-r${round}-${Date.now()}-${Math.random().toString(36).slice(2)}`;
        const crawleeConfig = new Configuration({ storageDir, persistStorage: false });
        return new HttpCrawler({
            requestHandlerTimeoutSecs: timeoutSecs,

            // Rate limiting
            maxRequestsPerMinute: rateLimits.maxRequestsPerMinute,
            maxRequestRetries: config.maxRequestRetries || 3,

            // High concurrency for throughput
            maxConcurrency: concurrency,

            // End of the round: the crawler stops after this many handled requests
            maxRequestsPerCrawl: roundMaxRequests,

            // Reduce periodic statistics logging (we have our own end statistics)
            statisticsOptions: {
                logIntervalSecs: 60,
            },

            // Accept additional MIME types (some STAC endpoints return JSON with incorrect Content-Type)
            additionalMimeTypes: ['application/geo+json', 'text/plain', 'binary/octet-stream', 'application/octet-stream'],

            async requestHandler({ request, json, body, crawler, log }) {
                results.stats.totalRequests++;
                globalStats.increment('totalRequests');
                const depth = request.userData?.depth || 0;
                const indent = '  '.repeat(depth);

                // Fallback: manually parse JSON if Crawlee's automatic parsing failed
                if (!json && body) {
                    try {
                        const bodyStr = typeof body === 'string' ? body : body.toString('utf8');
                        json = JSON.parse(bodyStr);
                        log.debug(`${indent}Manually parsed JSON for ${request.url} (${bodyStr.length} bytes)`);
                    } catch (parseError) {
                        log.warning(`${indent}Failed to parse response body as JSON: ${parseError.message}`);
                    }
                }

                try {
                    // Route based on request label
                    let kind = 'stac';
                    if (request.label === 'CATALOG') {
                        kind = await handleCatalog({ request, json, crawler, log, indent, results, config }) || 'stac';
                    } else if (request.label === 'COLLECTIONS') {
                        await handleCollections({ request, json, crawler, log, indent, results });
                    }

                    results.stats.successfulRequests++;
                    globalStats.increment('successfulRequests');
                    markHandled(request.url);
                    await resolveDirectory(request.url, kind, log);

                    // The URL is done for this cycle. The handlers remove it from the DB queue on
                    // their main path, but not on every early return (e.g. max depth, invalid
                    // collections response): a row left behind would be crawled in every round again
                    try {
                        await db.removeFromCollectionQueue(request.url);
                    } catch (err) {
                        log.warning(`${indent}Failed to remove URL from queue: ${err.message}`);
                    }

                    if (isShutdownRequested()) {
                        // Stop the round now: unprocessed URLs stay in the DB queue for the next run
                        crawler.stop('Shutdown requested, stopping the round');
                        return;
                    }
                    await ensureDbQueueBuffer(crawler, log);
                } catch (error) {
                    log.error(`${indent}Error handling ${request.label} at ${request.url}: ${error.message}`);
                    throw error;
                }
            },

            async failedRequestHandler({ request, error, log }) {
                results.stats.failedRequests++;
                globalStats.increment('failedRequests');
                const depth = request.userData?.depth || 0;
                const indent = '  '.repeat(depth);
                const catalogId = request.userData?.catalogId || 'unknown';

                if (error.message.includes('STAC validation')) {
                    log.info(`${indent}[STAC VALIDATION FAILED] ${catalogId} at ${request.url}`);
                    log.info(`${indent}   Reason: ${error.message}`);
                    results.stats.nonCompliant++;
                    globalStats.increment('nonCompliant');
                } else if (error.message.includes('timeout')) {
                    log.warning(`${indent}[TIMEOUT] ${catalogId} at ${request.url}`);
                } else if (error.message.includes('ENOTFOUND') || error.message.includes('ECONNREFUSED')) {
                    log.warning(`${indent}[CONNECTION FAILED] ${catalogId} at ${request.url}`);
                } else if (error.statusCode === 429) {
                    const retryAfter = error.response?.headers?.['retry-after'] || 'unknown';
                    log.warning(`${indent}[RATE LIMITED] ${catalogId} at ${request.url} - Retry-After: ${retryAfter}s`);
                } else if (error.code === 'ERR_NON_2XX_3XX_RESPONSE') {
                    log.warning(`${indent}[HTTP ERROR] ${catalogId} at ${request.url} - Status: ${error.statusCode}`);
                } else {
                    log.warning(`${indent}[FAILED] ${catalogId} at ${request.url}`);
                    log.warning(`${indent}   Error: ${error.message}`);
                }

                markHandled(request.url);
                await resolveDirectory(request.url, 'failed', log);

                // Retries are exhausted: the URL is done for this run, so it must not stay in the DB
                // queue (it is rediscovered from the source root in the next full re-crawl)
                try {
                    await db.removeFromCollectionQueue(request.url);
                } catch (err) {
                    log.warning(`${indent}Failed to remove failed URL from queue: ${err.message}`);
                }
            }
        }, crawleeConfig);
    }

    // Seed the crawler with catalog requests for this domain
    const initialRequests = catalogs
        .filter(catalog => !catalog.hasPendingQueue)
        .map(catalog => ({
            url: catalog.url,
            label: 'CATALOG',
            userData: {
                depth: 0,
                catalogId: catalog.id,
                catalogTitle: catalog.title,
                catalogSlug: catalog.slug,
                crawllogCatalogId: catalog.crawllogCatalogId,  // Pass for linking collections to crawllog_catalog
                isSourceRoot: true
            }
        }));

    // Register domain as active in global stats
    globalStats.domainStarted(domain);

    console.log(`  [${domain}] Starting: ${initialRequests.length} catalogs, max ${rateLimits.maxRequestsPerMinute} req/min, ${concurrency} concurrent, ${roundMaxRequests} requests per round`);

    let round = 0;
    let interrupted = false;
    while (true) {
        round++;
        roundHandled = 0;
        lastClaimedQueueId = 0;
        const roundStart = Date.now();
        const crawler = createRoundCrawler(round);
        currentCrawler = crawler;
        // Probes of the previous round are gone with its crawler; waiting URLs are still in the DB queue
        itemFilter.resetRound();

        // Seeds only in the first round; later rounds continue from the DB queue
        if (round === 1 && initialRequests.length > 0) {
            await crawler.addRequests(initialRequests);
        }
        await ensureDbQueueBuffer(crawler, crawleeLog);

        try {
            await crawler.run();
        } finally {
            // Free the in-memory queue of this round (it holds every handled request)
            await crawler.requestQueue?.drop().catch(() => {});
        }

        // Save the collections of this round before the next one starts
        const flush = await flushCollectionsToDb(results, crawleeLog, true);
        results.stats.collectionsSaved += flush.saved;
        results.stats.collectionsFailed += flush.failed;

        const minutes = (Date.now() - roundStart) / 60000;
        const perMinute = minutes > 0 ? Math.round(roundHandled / minutes) : 0;
        console.log(`  [${domain}] [ROUND ${round}] ${roundHandled} requests in ${Math.round(minutes)} min (${perMinute}/min), ${handledUrls.size} URLs handled in total, ${itemFilter.skipped} Item URLs skipped in ${itemFilter.itemDirectories} directories, ${memoryStatus()}`);

        // Fewer requests than the round limit: the crawler stopped because the queue was empty
        if (roundHandled < roundMaxRequests) {
            if (isShutdownRequested()) {
                interrupted = true;
                break;
            }
            // URLs that still waited for a probe that never finished stay in the DB queue:
            // another round claims them (probes again). Not after a round without any request.
            if (itemFilter.deferredCount > 0 && roundHandled > 0) continue;
            break;
        }
        if (isShutdownRequested()) {
            interrupted = true;
            break;
        }
    }

    if (interrupted) {
        console.log(`  [${domain}] Stopped in round ${round} (shutdown requested). Not marked as completed, continues from the DB queue on the next run.`);
    }

    // A source that had something to crawl but where not a single request was handled was not
    // crawled at all (e.g. requests dropped by the queue) -> do not mark it as completed,
    // otherwise its collections are deactivated at the end of the cycle
    const handledRequests = results.stats.totalRequests + results.stats.failedRequests;
    const nothingCrawled = initialRequests.length > 0 && handledRequests === 0;
    if (nothingCrawled) {
        console.warn(`  [${domain}] WARNING: no request was handled, sources are NOT marked as completed`);
    }

    // The rounds only end without interruption once this domain's queue is drained, so every
    // source of this domain is completely crawled -> record it in the crawl cycle (resume after
    // container stop)
    if (config.cycleId && !nothingCrawled && !interrupted) {
        try {
            await db.markSourcesCompleted(config.cycleId, catalogs.map(item => item.crawllogCatalogId));
        } catch (err) {
            console.error(`  [${domain}] Failed to mark catalog sources as completed in crawl cycle: ${err.message}`);
        }
    }
    
    // Update global stats with final counts
    globalStats.increment('collectionsSaved', results.stats.collectionsSaved);
    globalStats.increment('collectionsFailed', results.stats.collectionsFailed);
    globalStats.increment('collectionsFound', results.stats.collectionsFound);
    globalStats.increment('catalogsProcessed', results.stats.catalogsProcessed);
    globalStats.increment('stacCompliant', results.stats.stacCompliant);
    
    // Register domain as completed
    globalStats.domainCompleted(domain);
    
    // Clear catalogs array to free memory
    results.catalogs.length = 0;
    
    console.log(`  [${domain}] Finished: ${results.stats.collectionsFound} collections, ${results.stats.successfulRequests}/${results.stats.totalRequests} requests, ${results.stats.itemsFetched || 0} Items requested, ${itemFilter.skipped} Item URLs skipped without request`);

    return results;
}

/**
 * Creates and runs parallel Crawlee HttpCrawlers to crawl STAC catalogs
 * Groups catalogs by domain and crawls multiple domains simultaneously
 * @async
 * @param {Array<Object>} initialCatalogs - Array of catalog objects to start crawling from
 * @param {Object} config - Configuration object with timeout, depth, and parallel settings
 * @returns {Promise<Object>} Crawl results with collections and statistics
 */
async function crawlCatalogs(initialCatalogs, config = {}) {
    // Group catalogs by domain
    const domainMap = groupByDomain(initialCatalogs);
    
    // Log domain distribution
    logDomainStats(domainMap, 'catalogs');
    
    // Number of domains to crawl in parallel (default: 5)
    const parallelDomains = config.parallelDomains || 5;
    const maxRequestsPerMinutePerDomain = config.maxRequestsPerMinutePerDomain || 240;
    
    console.log(`\n=== Parallel Catalog Crawling Configuration ===`);
    console.log(`Parallel domains: ${parallelDomains}`);
    console.log(`Max requests/min per domain: ${maxRequestsPerMinutePerDomain}`);
    console.log(`Theoretical max throughput: ${parallelDomains * maxRequestsPerMinutePerDomain} req/min across all domains`);
    console.log(`===============================================\n`);
    
    // Create tasks for each domain, with shutdown check
    const domainTasks = Array.from(domainMap.entries()).map(([domain, catalogs]) => {
        return async () => {
            // Check if shutdown was requested before starting this domain
            if (isShutdownRequested()) {
                console.log(`  [${domain}] Skipped (shutdown requested)`);
                return { stats: { totalRequests: 0, successfulRequests: 0, failedRequests: 0, collectionsFound: 0, collectionsSaved: 0, collectionsFailed: 0, catalogsProcessed: 0, stacCompliant: 0, nonCompliant: 0 } };
            }
            return crawlSingleDomain(catalogs, domain, config);
        };
    });
    
    console.log(`Starting parallel crawl of ${domainMap.size} domains (${parallelDomains} at a time)...\n`);
    console.log(`Press Ctrl+C to pause (will stop after current batch and resume on next run)\n`);
    
    // Track total runtime for throughput calculation
    const crawlStartTime = Date.now();
    
    // Execute with concurrency limit
    const allResults = await executeWithConcurrency(
        domainTasks, 
        parallelDomains,
        (completed, total) => {
            if (isShutdownRequested()) {
                console.log(`\n>>> Shutdown requested. Stopping after current domains complete... <<<\n`);
            } else {
                console.log(`\n>>> Domain progress: ${completed}/${total} domains completed <<<\n`);
            }
        }
    );
    
    const crawlEndTime = Date.now();
    const totalRuntimeMs = crawlEndTime - crawlStartTime;
    const totalRuntimeMinutes = totalRuntimeMs / 60000;
    
    // Aggregate all statistics
    const aggregatedStats = aggregateStats(allResults);
    
    // Calculate actual throughput
    const requestsPerMinute = totalRuntimeMinutes > 0 
        ? Math.round(aggregatedStats.totalRequests / totalRuntimeMinutes) 
        : 0;
    
    console.log('\n=== Catalog Crawl Statistics ===');
    console.log(`   Domains Processed: ${domainMap.size}`);
    console.log(`   Total Runtime: ${Math.round(totalRuntimeMs / 1000)}s`);
    console.log(`   Total Requests: ${aggregatedStats.totalRequests}`);
    console.log(`   Requests/Min (actual): ${requestsPerMinute}`);
    console.log(`   Successful: ${aggregatedStats.successfulRequests}`);
    console.log(`   Failed: ${aggregatedStats.failedRequests}`);
    console.log(`   STAC Compliant: ${aggregatedStats.stacCompliant}`);
    console.log(`   Non-Compliant: ${aggregatedStats.nonCompliant}`);
    console.log(`   Catalogs Processed: ${aggregatedStats.catalogsProcessed}`);
    console.log(`   Collections Found: ${aggregatedStats.collectionsFound}`);
    console.log(`   Collections Saved to DB: ${aggregatedStats.collectionsSaved}`);
    console.log(`   Collections Failed: ${aggregatedStats.collectionsFailed}`);
    console.log('=========================================\n');

    return {
        collections: [],
        catalogs: [],
        stats: aggregatedStats
    };
}

export { crawlCatalogs, crawlSingleDomain };
