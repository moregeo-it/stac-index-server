/**
 * @fileoverview Catalog domains are crawled in rounds with a fresh Crawlee crawler each
 *
 * A Crawlee request queue keeps every handled request in memory. On large sources (hundreds of
 * thousands of child catalogs) one crawler per domain grew until the process crashed with
 * "JavaScript heap out of memory". The domain crawl now stops after roundMaxRequests handled
 * requests and continues with a fresh crawler from the DB queue.
 */

import { jest } from '@jest/globals';
import http from 'node:http';

// Simulated crawllog_collection queue: rows { id, url }
let queue = [];
let nextId = 1;
const enqueue = (url) => {
    if (!queue.some(row => row.url === url)) queue.push({ id: nextId++, url });
};

let onHandle = async () => {};
const handledUrls = [];
const mockHandleCatalog = jest.fn(async ({ request }) => {
    handledUrls.push(request.url);
    await onHandle(request.url);
});

let shutdown = false;

const mockDb = {
    claimCollectionQueueBatch: jest.fn(async ({ limit, afterId = 0 }) => queue
        .filter(row => row.id > afterId)
        .slice(0, limit)
        .map(row => ({ id: row.id, url: row.url, crawllogCatalogId: 1, slug: 'c', isApi: false }))),
    removeFromCollectionQueue: jest.fn(async (url) => {
        const before = queue.length;
        queue = queue.filter(row => row.url !== url);
        return before - queue.length;
    }),
    removeQueueEntriesByIds: jest.fn(async (ids) => {
        const before = queue.length;
        queue = queue.filter(row => !ids.includes(row.id));
        return before - queue.length;
    }),
    markSourcesCompleted: jest.fn(async () => {})
};

jest.unstable_mockModule('../utils/handlers.js', () => ({
    handleCatalog: mockHandleCatalog,
    handleCollections: jest.fn(),
    flushCollectionsToDb: jest.fn(async () => ({ saved: 0, failed: 0 }))
}));
jest.unstable_mockModule('../utils/db.js', () => ({ default: mockDb }));
jest.unstable_mockModule('../index.js', () => ({
    isShutdownRequested: jest.fn(() => shutdown)
}));

const { crawlSingleDomain } = await import('../catalogs/catalog.js');
const { log: crawleeLog, LogLevel } = await import('crawlee');

describe('Catalog domain crawl in rounds', () => {
    let server;
    let baseUrl;
    const config = { maxConcurrencyPerDomain: 1, timeout: 10000, roundMaxRequests: 3, cycleId: 7 };
    const catalogs = () => [{ id: 1, url: `${baseUrl}/catalog.json`, slug: 'c', crawllogCatalogId: 1 }];

    beforeAll(async () => {
        crawleeLog.setLevel(LogLevel.OFF);
        jest.spyOn(console, 'log').mockImplementation(() => {});
        server = http.createServer((req, res) => {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ type: 'Catalog', stac_version: '1.0.0', id: 'c', description: 'd', links: [] }));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
    });

    afterAll(async () => {
        await new Promise(resolve => server.close(resolve));
        console.log.mockRestore();
    });

    beforeEach(() => {
        queue = [];
        nextId = 1;
        handledUrls.length = 0;
        shutdown = false;
        onHandle = async () => {};
        jest.clearAllMocks();
    });

    test('a queue larger than one round is crawled completely over several rounds', async () => {
        for (let i = 0; i < 8; i++) enqueue(`${baseUrl}/child-${i}.json`);

        await crawlSingleDomain(catalogs(), '127.0.0.1', config);

        // seed + 8 children, each exactly once, with 3 requests per round
        expect(handledUrls).toHaveLength(9);
        expect(new Set(handledUrls).size).toBe(9);
        expect(queue).toHaveLength(0);
        expect(mockDb.markSourcesCompleted).toHaveBeenCalledWith(7, [1]);
        const roundLines = console.log.mock.calls.map(call => call[0]).filter(line => /\[ROUND \d+\]/.test(line));
        expect(roundLines.length).toBeGreaterThanOrEqual(3);
    }, 60000);

    test('a URL that is enqueued again after it was handled is not crawled twice', async () => {
        const dup = `${baseUrl}/dup.json`;
        enqueue(dup);
        for (let i = 0; i < 5; i++) enqueue(`${baseUrl}/child-${i}.json`);
        // The last child links back to dup, which was handled in an earlier round
        onHandle = async (url) => {
            if (url.endsWith('/child-4.json')) enqueue(dup);
        };

        await crawlSingleDomain(catalogs(), '127.0.0.1', config);

        expect(handledUrls.filter(url => url === dup)).toHaveLength(1);
        expect(queue).toHaveLength(0);
        expect(mockDb.removeQueueEntriesByIds).toHaveBeenCalled();
    }, 60000);

    test('a shutdown stops the domain without marking it completed; the rest stays queued', async () => {
        for (let i = 0; i < 8; i++) enqueue(`${baseUrl}/child-${i}.json`);
        onHandle = async (url) => {
            if (url.endsWith('/child-1.json')) shutdown = true;
        };

        await crawlSingleDomain(catalogs(), '127.0.0.1', config);

        expect(handledUrls.length).toBeLessThan(9);
        expect(queue.length).toBeGreaterThan(0);
        expect(mockDb.markSourcesCompleted).not.toHaveBeenCalled();
    }, 60000);
});
