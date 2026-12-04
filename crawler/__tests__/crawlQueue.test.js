/**
 * @fileoverview Regression test: own Crawlee request queue per domain crawler
 *
 * Every domain crawler has its own Crawlee request queue. With the shared global queue a
 * second crawl cycle in the same process dropped every URL of the first one as duplicate
 * (0/0 requests), still marked the sources as completed and the end of the cycle then
 * deactivated their collections.
 */

import { jest } from '@jest/globals';
import http from 'node:http';

const mockHandleCatalog = jest.fn(async () => {});
const mockDb = {
    claimCollectionQueueBatch: jest.fn(async () => []),
    markSourcesCompleted: jest.fn(async () => {}),
    removeFromCollectionQueue: jest.fn(async () => 0)
};

jest.unstable_mockModule('../utils/handlers.js', () => ({
    handleCatalog: mockHandleCatalog,
    handleCollections: jest.fn(),
    flushCollectionsToDb: jest.fn(async () => ({ saved: 0, failed: 0 }))
}));
jest.unstable_mockModule('../utils/db.js', () => ({ default: mockDb }));
jest.unstable_mockModule('../index.js', () => ({
    isShutdownRequested: jest.fn().mockReturnValue(false)
}));

const { crawlCatalogs } = await import('../catalogs/catalog.js');
const { log: crawleeLog, LogLevel } = await import('crawlee');

describe('Crawlee request queue per crawler', () => {
    let server;
    let baseUrl;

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

    test('a second crawl cycle in the same process crawls the source again', async () => {
        const catalogs = [{ id: 1, url: `${baseUrl}/catalog.json`, slug: 'c', crawllogCatalogId: 1 }];
        const config = { parallelDomains: 1, maxConcurrencyPerDomain: 1, timeout: 10000 };

        await crawlCatalogs(catalogs, { ...config, cycleId: 1 });
        await crawlCatalogs(catalogs, { ...config, cycleId: 2 });

        expect(mockHandleCatalog).toHaveBeenCalledTimes(2);
        expect(mockDb.markSourcesCompleted).toHaveBeenNthCalledWith(1, 1, [1]);
        expect(mockDb.markSourcesCompleted).toHaveBeenNthCalledWith(2, 2, [1]);
    }, 60000);
});
