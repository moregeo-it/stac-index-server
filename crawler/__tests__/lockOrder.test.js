import { jest } from '@jest/globals';
import db from '../utils/db.js';

/**
 * The keyword/extension/provider upserts lock shared rows until the collection transaction
 * commits. Collections with the same keywords in a different order deadlocked each other
 * (thousands per day on the production DB). The rows must be locked in one fixed order.
 */

function mockClient() {
  let nextId = 1;
  const client = {
    query: jest.fn(async sql => {
      if (/SELECT id FROM collection WHERE stac_id/.test(sql)) return { rows: [] };
      if (/INSERT INTO collection \(/.test(sql)) return { rows: [{ id: 7 }] };
      if (/RETURNING id/.test(sql)) return { rows: [{ id: nextId++ }] };
      return { rows: [], rowCount: 0 };
    }),
    release: jest.fn()
  };
  jest.spyOn(db.pool, 'connect').mockResolvedValue(client);
  return client;
}

const upsertedValues = (client, table) => client.query.mock.calls
  .filter(([sql]) => new RegExp(`INSERT INTO ${table} \\(`).test(sql))
  .map(([, params]) => params[0]);

const baseCollection = {
  id: 'pace-oci',
  sourceSlug: 'cmr',
  title: 'PACE OCI',
  description: 'd',
  license: 'proprietary',
  crawledUrl: 'https://cmr.earthdata.nasa.gov/stac/collections/pace-oci'
};

describe('insertOrUpdateCollection - lock order of shared rows', () => {
  beforeEach(() => {
    jest.restoreAllMocks();
  });

  test('keywords in a different order are upserted in the same order', async () => {
    const a = mockClient();
    await db.insertOrUpdateCollection({ ...baseCollection, keywords: ['OCEAN', 'NASA', 'PACE'] });
    const b = mockClient();
    await db.insertOrUpdateCollection({ ...baseCollection, keywords: ['PACE', 'OCEAN', 'NASA'] });

    expect(upsertedValues(a, 'keywords')).toEqual(['NASA', 'OCEAN', 'PACE']);
    expect(upsertedValues(b, 'keywords')).toEqual(['NASA', 'OCEAN', 'PACE']);
  });

  test('duplicate and empty keywords are skipped', async () => {
    const client = mockClient();
    await db.insertOrUpdateCollection({ ...baseCollection, keywords: ['b', '', 'a', 'b', null] });

    expect(upsertedValues(client, 'keywords')).toEqual(['a', 'b']);
    const links = client.query.mock.calls.filter(([sql]) => /INSERT INTO collection_keywords/.test(sql));
    expect(links).toHaveLength(2);
  });

  test('stac extensions are upserted in sorted order', async () => {
    const client = mockClient();
    await db.insertOrUpdateCollection({
      ...baseCollection,
      stac_extensions: ['https://stac-extensions.github.io/sat/v1.0.0/schema.json', 'https://stac-extensions.github.io/eo/v1.1.0/schema.json']
    });

    expect(upsertedValues(client, 'stac_extensions')).toEqual([
      'https://stac-extensions.github.io/eo/v1.1.0/schema.json',
      'https://stac-extensions.github.io/sat/v1.0.0/schema.json'
    ]);
  });

  test('providers are upserted by name in sorted order, the first duplicate keeps its roles', async () => {
    const client = mockClient();
    await db.insertOrUpdateCollection({
      ...baseCollection,
      providers: [
        { name: 'NASA', roles: ['producer'] },
        { name: 'ESA', roles: ['host'] },
        { name: 'NASA', roles: ['licensor'] },
        { roles: ['host'] }
      ]
    });

    expect(upsertedValues(client, 'providers')).toEqual(['ESA', 'NASA']);
    const nasaLink = client.query.mock.calls.find(([sql, params]) => /INSERT INTO collection_providers/.test(sql) && params[1] === 2);
    expect(nasaLink[1][2]).toBe('producer');
  });
});
