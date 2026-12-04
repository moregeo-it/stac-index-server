import { jest } from '@jest/globals';
import db from '../utils/db.js';

/**
 * insertOrUpdateCollection must store the registered catalog/API a collection was
 * crawled from (collection.crawllog_catalog_id), see db/init/09_collection_catalog_link.sql.
 */

function mockClient({ existingId = null } = {}) {
  const client = {
    query: jest.fn(async sql => {
      if (/SELECT id FROM collection WHERE stac_id/.test(sql)) {
        return { rows: existingId ? [{ id: existingId }] : [] };
      }
      if (/INSERT INTO collection \(/.test(sql)) {
        return { rows: [{ id: 7 }] };
      }
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn()
  };
  jest.spyOn(db.pool, 'connect').mockResolvedValue(client);
  return client;
}

const baseCollection = {
  id: 'sentinel-2-l2a',
  sourceSlug: 'earth-search',
  title: 'Sentinel-2 L2A',
  description: 'd',
  license: 'proprietary',
  crawledUrl: 'https://earth-search.aws.element84.com/v1/collections/sentinel-2-l2a'
};

describe('insertOrUpdateCollection - link to crawllog_catalog', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('stores crawllog_catalog_id on insert', async () => {
    const client = mockClient();

    await db.insertOrUpdateCollection({ ...baseCollection, crawllogCatalogId: 12 });

    const [sql, params] = client.query.mock.calls.find(([q]) => /INSERT INTO collection \(/.test(q));
    expect(sql).toMatch(/crawllog_catalog_id\s*\)/);
    expect(params).toHaveLength(13);
    expect(params[12]).toBe(12);
  });

  test('updates crawllog_catalog_id but keeps the existing value when none is known', async () => {
    const client = mockClient({ existingId: 5 });

    await db.insertOrUpdateCollection({ ...baseCollection, crawllogCatalogId: 12 });
    let [sql, params] = client.query.mock.calls.find(([q]) => /UPDATE collection SET/.test(q));
    expect(sql).toMatch(/crawllog_catalog_id = COALESCE\(\$14, crawllog_catalog_id\)/);
    expect(params[12]).toBe(5); // WHERE id
    expect(params[13]).toBe(12);

    client.query.mockClear();
    await db.insertOrUpdateCollection({ ...baseCollection });
    [sql, params] = client.query.mock.calls.find(([q]) => /UPDATE collection SET/.test(q));
    expect(params[13]).toBeNull();
  });
});
