/**
 * @fileoverview claimCollectionQueueBatch keeps the claimed rows in crawllog_collection until
 * they are processed, so a stopped container resumes them; a cursor prevents double claims.
 */

import { jest } from '@jest/globals';
import db from '../utils/db.js';

describe('claimCollectionQueueBatch', () => {
    test('does not delete the claimed rows and continues after the cursor', async () => {
        const query = jest.spyOn(db.pool, 'query').mockResolvedValue({
            rows: [
                { id: 5, source_url: 'https://a/collections/x', crawllog_catalog_id: 3, slug: 's', is_api: true },
                { id: 9, source_url: 'https://a/collections/y', crawllog_catalog_id: 3, slug: 's', is_api: true }
            ]
        });

        const batch = await db.claimCollectionQueueBatch({ limit: 10, isApi: true, crawllogCatalogIds: [3], afterId: 4 });

        const [sql, params] = query.mock.calls[0];
        expect(sql).not.toMatch(/DELETE/i);
        expect(sql).toMatch(/cc\.id > \$1/);
        expect(params).toEqual([4, true, [3], 10]);
        expect(batch.map(item => item.id)).toEqual([5, 9]);
        expect(batch[0]).toMatchObject({ url: 'https://a/collections/x', crawllogCatalogId: 3, slug: 's', isApi: true });
        query.mockRestore();
    });
});
