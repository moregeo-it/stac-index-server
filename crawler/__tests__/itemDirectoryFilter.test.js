/**
 * @fileoverview Items linked as rel="child" (e.g. PGC strips) are skipped by directory
 *
 * The PGC catalog links ~1 million STAC Items with rel="child". The crawler requested each of
 * them although Items contain no collections, which made one source take most of a week.
 */

import { jest } from '@jest/globals';
import http from 'node:http';
import { ItemDirectoryFilter, directoryOf } from '../utils/itemDirectoryFilter.js';

describe('ItemDirectoryFilter', () => {
    const entry = (url, id = 0) => ({ id, url });

    test('directoryOf strips the file name, query and hash', () => {
        expect(directoryOf('https://a.org/x/y/item.json?sig=1#f')).toBe('https://a.org/x/y/');
        expect(directoryOf('https://a.org/x/y/collections')).toBe('https://a.org/x/y/');
    });

    test('a directory whose probes are all Items is dropped, waiting URLs included', () => {
        const filter = new ItemDirectoryFilter({ probes: 3 });
        const urls = Array.from({ length: 10 }, (_, i) => `https://a.org/strips/s75/item-${i}.json`);
        const decisions = urls.map((url, i) => filter.admit(entry(url, i)));

        expect(decisions.slice(0, 3)).toEqual(['add', 'add', 'add']);
        expect(decisions.slice(3).every(d => d === 'defer')).toBe(true);
        expect(filter.deferredCount).toBe(7);

        expect(filter.resolve(urls[0], 'item')).toEqual({ release: [], drop: [] });
        expect(filter.resolve(urls[1], 'item')).toEqual({ release: [], drop: [] });
        const { release, drop } = filter.resolve(urls[2], 'item');
        expect(release).toEqual([]);
        expect(drop.map(e => e.id)).toEqual([3, 4, 5, 6, 7, 8, 9]);
        expect(filter.deferredCount).toBe(0);

        // URLs of that directory found later are skipped right away
        expect(filter.admit(entry('https://a.org/strips/s75/item-99.json'))).toBe('skip');
        expect(filter.skipped).toBe(8);
        expect(filter.itemDirectories).toBe(1);
    });

    test('a Catalog among the probes opens the directory and releases the waiting URLs', () => {
        const filter = new ItemDirectoryFilter({ probes: 3 });
        const urls = Array.from({ length: 6 }, (_, i) => `https://a.org/flat/child-${i}.json`);
        urls.forEach((url, i) => filter.admit(entry(url, i)));

        filter.resolve(urls[0], 'item');
        const { release, drop } = filter.resolve(urls[1], 'stac');
        expect(release.map(e => e.id)).toEqual([3, 4, 5]);
        expect(drop).toEqual([]);
        expect(filter.admit(entry('https://a.org/flat/child-9.json'))).toBe('add');
    });

    test('probes that fail without a decision open the directory (nothing is lost)', () => {
        const filter = new ItemDirectoryFilter({ probes: 3 });
        const urls = Array.from({ length: 5 }, (_, i) => `https://a.org/d/x-${i}.json`);
        urls.forEach((url, i) => filter.admit(entry(url, i)));

        filter.resolve(urls[0], 'item');
        filter.resolve(urls[1], 'failed');
        const { release } = filter.resolve(urls[2], 'item');
        expect(release.map(e => e.id)).toEqual([3, 4]);
    });

    test('Item siblings split over two queue batches are still recognized', () => {
        const filter = new ItemDirectoryFilter({ probes: 3 });
        // First batch ends with one URL of the directory; it is answered before the next batch
        expect(filter.admit(entry('https://a.org/s/i-0.json', 0))).toBe('add');
        filter.resolve('https://a.org/s/i-0.json', 'item');

        const rest = Array.from({ length: 5 }, (_, i) => filter.admit(entry(`https://a.org/s/i-${i + 1}.json`, i + 1)));
        expect(rest).toEqual(['add', 'add', 'defer', 'defer', 'defer']);
        filter.resolve('https://a.org/s/i-1.json', 'item');
        expect(filter.resolve('https://a.org/s/i-2.json', 'item').drop).toHaveLength(3);
    });

    test('resetRound forgets unfinished probes and waiting URLs but keeps decisions', () => {
        const filter = new ItemDirectoryFilter({ probes: 2 });
        ['a', 'b'].forEach((n, i) => filter.admit(entry(`https://a.org/items/${n}.json`, i)));
        filter.resolve('https://a.org/items/a.json', 'item');
        filter.resolve('https://a.org/items/b.json', 'item');

        ['x', 'y', 'z'].forEach((n, i) => filter.admit(entry(`https://a.org/open/${n}.json`, i)));
        expect(filter.deferredCount).toBe(1);

        filter.resetRound();
        expect(filter.deferredCount).toBe(0);
        expect(filter.admit(entry('https://a.org/items/c.json'))).toBe('skip');
        // The probe that never answered may be repeated
        expect(filter.admit(entry('https://a.org/open/z.json'))).toBe('add');
        expect(filter.admit(entry('https://a.org/open/w.json'))).toBe('add');
    });

    test('one child per directory (usual layout) is never delayed', () => {
        const filter = new ItemDirectoryFilter({ probes: 3 });
        for (let i = 0; i < 100; i++) {
            expect(filter.admit(entry(`https://a.org/cat/child-${i}/catalog.json`, i))).toBe('add');
        }
        expect(filter.deferredCount).toBe(0);
    });
});

// ---------------------------------------------------------------------------------------------
// handleCatalog / tryCollectionEndpoints
// ---------------------------------------------------------------------------------------------

describe('handleCatalog with Items and nested catalogs', () => {
    let handleCatalog;
    let tryCollectionEndpoints;
    let mockDb;

    beforeAll(async () => {
        jest.resetModules();
        mockDb = {
            insertOrUpdateCatalog: jest.fn(),
            enqueueCollectionUrl: jest.fn(async () => {}),
            removeFromCollectionQueue: jest.fn(async () => {}),
            markCatalogCrawled: jest.fn(async () => {}),
            isCollectionUrlCrawled: jest.fn(async () => false)
        };
        jest.unstable_mockModule('../utils/db.js', () => ({ default: mockDb }));
        ({ handleCatalog } = await import('../utils/handlers.js'));
        ({ tryCollectionEndpoints } = await import('../utils/endpoints.js'));
    });

    beforeEach(() => jest.clearAllMocks());

    const log = { info: jest.fn(), debug: jest.fn(), warning: jest.fn() };
    const results = () => ({ collections: [], catalogs: [], stats: { nonCompliant: 0, stacCompliant: 0, catalogsProcessed: 0, collectionsFound: 0 } });
    const catalog = { type: 'Catalog', stac_version: '1.0.0', id: 'cat', description: 'd', links: [] };

    test('a STAC Item is reported as item: no error, not saved, no /collections probe', async () => {
        const item = {
            type: 'Feature', stac_version: '1.1.0', id: 'SETSM_x', geometry: null, properties: { datetime: null },
            links: [{ rel: 'parent', href: 'https://a.org/s75e164.json' }], assets: {}
        };
        const res = results();
        const kind = await handleCatalog({
            request: { url: 'https://a.org/s75e164/SETSM_x.json', userData: { depth: 0 } },
            json: item, crawler: {}, log, indent: '', results: res
        });

        expect(kind).toBe('item');
        expect(res.stats.itemsFetched).toBe(1);
        expect(res.stats.nonCompliant).toBe(0);
        expect(mockDb.insertOrUpdateCatalog).not.toHaveBeenCalled();
        expect(mockDb.enqueueCollectionUrl).not.toHaveBeenCalled();
    });

    test('a nested catalog without a collections link does not guess /collections', async () => {
        const kind = await handleCatalog({
            request: { url: 'https://a.org/strips/s75e164.json', userData: { depth: 0 } },
            json: catalog, crawler: {}, log, indent: '', results: results()
        });

        expect(kind).toBe('stac');
        const queued = mockDb.enqueueCollectionUrl.mock.calls.map(call => call[0].sourceUrl);
        expect(queued.some(url => url.endsWith('/collections'))).toBe(false);
    });

    test('the root of a source still guesses /collections', async () => {
        await handleCatalog({
            request: { url: 'https://a.org/catalog.json', userData: { depth: 0, isSourceRoot: true } },
            json: catalog, crawler: {}, log, indent: '', results: results()
        });

        const queued = mockDb.enqueueCollectionUrl.mock.calls.map(call => call[0].sourceUrl);
        expect(queued).toContain('https://a.org/collections');
    });

    test('an explicit rel="data" link is followed on nested catalogs too', async () => {
        const links = [{ rel: 'data', href: 'https://a.org/api/collections', getAbsoluteUrl: () => 'https://a.org/api/collections' }];
        await tryCollectionEndpoints({ getLinks: () => links }, 'https://a.org/sub/catalog.json', 'sub', 1, {}, log, '', null, 1, { allowFallback: false });

        expect(mockDb.enqueueCollectionUrl).toHaveBeenCalledWith({ sourceUrl: 'https://a.org/api/collections', crawllogCatalogId: 1 });
    });
});

// ---------------------------------------------------------------------------------------------
// Domain crawl against a local server laid out like the PGC catalog
// ---------------------------------------------------------------------------------------------

describe('Catalog domain crawl skips Items linked as children', () => {
    let crawlSingleDomain;
    let server;
    let baseUrl;
    let queue;
    let nextId;
    const requested = [];

    const enqueue = (url) => {
        if (!queue.some(row => row.url === url)) queue.push({ id: nextId++, url });
    };

    const mockDb = {
        claimCollectionQueueBatch: jest.fn(async ({ limit, afterId = 0 }) => queue
            .filter(row => row.id > afterId)
            .slice(0, limit)
            .map(row => ({ id: row.id, url: row.url, crawllogCatalogId: 1, slug: 'pgc', isApi: false }))),
        removeFromCollectionQueue: jest.fn(async (url) => {
            queue = queue.filter(row => row.url !== url);
        }),
        removeQueueEntriesByIds: jest.fn(async (ids) => {
            queue = queue.filter(row => !ids.includes(row.id));
        }),
        markSourcesCompleted: jest.fn(async () => {})
    };

    beforeAll(async () => {
        jest.resetModules();
        jest.unstable_mockModule('../utils/handlers.js', () => ({
            // Stand-in for handleCatalog: what it returns for Items and catalogs
            handleCatalog: jest.fn(async ({ json }) => (json?.type === 'Feature' ? 'item' : 'stac')),
            handleCollections: jest.fn(),
            flushCollectionsToDb: jest.fn(async () => ({ saved: 0, failed: 0 }))
        }));
        jest.unstable_mockModule('../utils/db.js', () => ({ default: mockDb }));
        jest.unstable_mockModule('../index.js', () => ({ isShutdownRequested: jest.fn(() => false) }));
        ({ crawlSingleDomain } = await import('../catalogs/catalog.js'));
        const { log: crawleeLog, LogLevel } = await import('crawlee');
        crawleeLog.setLevel(LogLevel.OFF);

        server = http.createServer((req, res) => {
            requested.push(req.url);
            res.writeHead(200, { 'Content-Type': 'application/json' });
            const isItem = req.url.startsWith('/strips/') || req.url.startsWith('/mixed/item');
            res.end(JSON.stringify(isItem
                ? { type: 'Feature', stac_version: '1.1.0', id: req.url, properties: {}, links: [] }
                : { type: 'Catalog', stac_version: '1.0.0', id: req.url, description: 'd', links: [] }));
        });
        await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
        baseUrl = `http://127.0.0.1:${server.address().port}`;
        jest.spyOn(console, 'log').mockImplementation(() => {});
    });

    afterAll(async () => {
        await new Promise(resolve => server.close(resolve));
        console.log.mockRestore();
    });

    beforeEach(() => {
        queue = [];
        nextId = 1;
        requested.length = 0;
        jest.clearAllMocks();
    });

    function fillQueue() {
        // Two strip directories with 40 Items each (linked as children)
        for (const dir of ['s75e164', 's75e165']) {
            for (let i = 0; i < 40; i++) enqueue(`${baseUrl}/strips/${dir}/SETSM_${i}.json`);
        }
        // A flat directory of 12 child catalogs: all must be crawled
        for (let i = 0; i < 12; i++) enqueue(`${baseUrl}/flat/child-${i}.json`);
        // Mixed: two Items first, then catalogs -> crawled normally
        enqueue(`${baseUrl}/mixed/item-0.json`);
        enqueue(`${baseUrl}/mixed/item-1.json`);
        for (let i = 0; i < 6; i++) enqueue(`${baseUrl}/mixed/cat-${i}.json`);
    }

    async function crawl(config) {
        await crawlSingleDomain([{ id: 1, url: `${baseUrl}/catalog.json`, slug: 'pgc', crawllogCatalogId: 1 }], '127.0.0.1', {
            timeout: 10000, cycleId: 7, ...config
        });
    }

    test.each([
        // A probe still running when a round ends is lost and repeated in the next round
        ['one round', { maxConcurrencyPerDomain: 4, roundMaxRequests: 1000 }, 3],
        ['many small rounds', { maxConcurrencyPerDomain: 2, roundMaxRequests: 4 }, 5]
    ])('only the probes of an Item directory are requested, every catalog is crawled (%s)', async (_name, config, maxPerDir) => {
        fillQueue();
        await crawl(config);

        const strips = requested.filter(url => url.startsWith('/strips/'));
        for (const dir of ['s75e164', 's75e165']) {
            const count = strips.filter(url => url.includes(`/${dir}/`)).length;
            expect(count).toBeGreaterThanOrEqual(3);
            expect(count).toBeLessThanOrEqual(maxPerDir);
        }
        expect(new Set(requested.filter(url => url.startsWith('/flat/'))).size).toBe(12);
        expect(new Set(requested.filter(url => url.startsWith('/mixed/'))).size).toBe(8);
        expect(requested).toContain('/catalog.json');

        // Skipped Items are gone from the DB queue, the source is complete
        expect(queue).toHaveLength(0);
        expect(mockDb.markSourcesCompleted).toHaveBeenCalledWith(7, [1]);
    }, 60000);
});
