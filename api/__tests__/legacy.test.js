/**
 * Tests for the legacy STAC Index endpoints (routes/legacy.js) and their STAC
 * representation (routes/indexCatalogs.js). Database and outbound HTTP are mocked.
 */
const request = require('supertest');

jest.mock('../db/db_APIconnection', () => ({
  query: jest.fn(),
  ping: jest.fn().mockResolvedValue({ ok: true }),
  getPoolStats: jest.fn(),
  closePool: jest.fn()
}));

jest.mock('../utils/safeFetch', () => {
  const actual = jest.requireActual('../utils/safeFetch');
  return { ...actual, safeFetchJson: jest.fn() };
});

const { query } = require('../db/db_APIconnection');
const { safeFetchJson, FetchError } = require('../utils/safeFetch');
const app = require('../app');

const CREATED = new Date('2020-08-20T00:00:00.000Z');
const UPDATED = new Date('2023-03-10T19:00:00.000Z');

const CATALOG_ROW = {
  id: 2,
  url: 'https://earth-search.aws.element84.com/v1/',
  slug: 'earth-search',
  title: 'Earth Search',
  summary: 'A STAC API of [AWS Public Datasets](https://registry.opendata.aws/).',
  access: 'public',
  access_info: null,
  is_api: true,
  created: CREATED,
  updated: UPDATED
};

const PRIVATE_ROW = {
  ...CATALOG_ROW,
  id: 3,
  slug: 'secret',
  title: 'Secret',
  url: 'https://secret.example.org/',
  access: 'private',
  access_info: 'Contact us',
  is_api: false
};

const ECOSYSTEM_ROW = {
  id: 78,
  url: 'https://github.com/crim-ca/stac-app',
  title: 'CRIM STAC API',
  summary: 'STAC API implementation',
  categories: ['Server'],
  created: CREATED,
  updated: UPDATED,
  language: 'Python'
};

const TUTORIAL_ROW = {
  id: 17,
  url: 'https://example.org/tutorial',
  title: 'A tutorial',
  summary: 'Covers things',
  tags: ['python'],
  created: CREATED,
  updated: UPDATED,
  language: 'en'
};

const LONG_SUMMARY = 'This summary is long enough to pass the minimum length of fifty characters.';

/**
 * Installs a query mock that dispatches on the SQL text.
 * `overrides` maps a substring of the SQL to a result (rows array or function).
 */
function mockQueries(overrides = {}) {
  query.mockImplementation(async (sql, params) => {
    for (const [needle, result] of Object.entries(overrides)) {
      if (sql.includes(needle)) {
        const rows = typeof result === 'function' ? await result(sql, params) : result;
        return { rows };
      }
    }
    if (sql.includes('FROM catalogs WHERE slug')) {
      return { rows: [CATALOG_ROW, PRIVATE_ROW].filter(r => r.slug === params[0]) };
    }
    if (sql.includes('FROM catalogs')) return { rows: [CATALOG_ROW, PRIVATE_ROW] };
    if (sql.includes('FROM ecosystem')) return { rows: [ECOSYSTEM_ROW] };
    if (sql.includes('FROM tutorials')) return { rows: [TUTORIAL_ROW] };
    if (sql.includes('FROM collection')) {
      return {
        rows: [
          {
            stac_id: 'earth-search_sentinel-2-l2a',
            title: 'Sentinel-2 L2A',
            source_url: 'https://earth-search.aws.element84.com/v1/collections/sentinel-2-l2a'
          }
        ]
      };
    }
    return { rows: [] };
  });
}

beforeEach(() => {
  query.mockReset();
  safeFetchJson.mockReset();
  mockQueries();
});

describe('Legacy read endpoints', () => {
  test('GET /catalogs returns the original format without email', async () => {
    const res = await request(app).get('/catalogs').expect(200);
    expect(Array.isArray(res.body)).toBe(true);
    expect(res.body[0]).toEqual({
      id: 2,
      url: CATALOG_ROW.url,
      slug: 'earth-search',
      title: 'Earth Search',
      summary: CATALOG_ROW.summary,
      access: 'public',
      created: '2020-08-20T00:00:00.000Z',
      updated: '2023-03-10T19:00:00.000Z',
      isPrivate: false,
      isApi: true,
      accessInfo: null
    });
    // Key order of the original API
    expect(Object.keys(res.body[0])).toEqual([
      'id',
      'url',
      'slug',
      'title',
      'summary',
      'access',
      'created',
      'updated',
      'isPrivate',
      'isApi',
      'accessInfo'
    ]);
    expect(res.body[1].isPrivate).toBe(true);
    expect(res.body[1].accessInfo).toBe('Contact us');
    expect(query.mock.calls[0][0]).not.toMatch(/email/);
  });

  test('GET /catalogs/:slug returns a single catalog', async () => {
    const res = await request(app).get('/catalogs/earth-search').expect(200);
    expect(res.body.slug).toBe('earth-search');
    expect(res.body).not.toHaveProperty('email');
  });

  test('GET /catalogs/:slug returns the legacy 404 error', async () => {
    const res = await request(app).get('/catalogs/unknown').expect(404);
    expect(res.body).toEqual({ error: "Catalog with slug 'unknown' doesn't exist" });
  });

  test('GET /ecosystem and /tutorials return arrays in the original format', async () => {
    const eco = await request(app).get('/ecosystem').expect(200);
    expect(Object.keys(eco.body[0])).toEqual([
      'id',
      'url',
      'title',
      'summary',
      'categories',
      'created',
      'updated',
      'language'
    ]);
    const tut = await request(app).get('/tutorials').expect(200);
    expect(Object.keys(tut.body[0])).toEqual(['id', 'url', 'title', 'summary', 'tags', 'created', 'updated', 'language']);
  });

  test('GET /newest returns ecosystem, data and tutorials', async () => {
    const res = await request(app).get('/newest').expect(200);
    expect(Object.keys(res.body)).toEqual(['ecosystem', 'data', 'tutorials']);
    expect(res.body.data[0].isApi).toBe(true);
    const newestQueries = query.mock.calls.filter(([sql]) => sql.includes('ORDER BY created DESC LIMIT $1'));
    expect(newestQueries).toHaveLength(3);
    newestQueries.forEach(([, params]) => expect(params).toEqual([3]));
  });

  test('GET /languages, /spoken_languages and /tags return the static lists', async () => {
    const languages = await request(app).get('/languages').expect(200);
    expect(languages.body).toEqual(expect.arrayContaining(['Python', 'JavaScript', 'Web', 'Other', 'PureScript']));

    const spoken = await request(app).get('/spoken_languages').expect(200);
    expect(spoken.body).toContainEqual({ code: 'en', name: 'English' });

    const tags = await request(app).get('/tags').expect(200);
    expect(tags.body).toEqual([
      'api',
      'cli',
      'client',
      'data creation',
      'data processing',
      'other',
      'server',
      'static',
      'validation',
      'visualization'
    ]);
  });

  test('GET /sitemap.xml lists website pages and catalogs', async () => {
    const res = await request(app).get('/sitemap.xml').expect(200);
    expect(res.headers['content-type']).toMatch(/application\/xml/);
    expect(res.text).toContain('<loc>https://stacindex.org/</loc>');
    expect(res.text).toContain('<loc>https://stacindex.org/catalogs/earth-search</loc>');
  });

  test('database errors return the legacy 500 error', async () => {
    query.mockRejectedValue(new Error('db down'));
    const res = await request(app).get('/catalogs').expect(500);
    expect(res.body).toEqual({ error: 'Internal Server Error' });
  });
});

describe('POST /add', () => {
  const post = body => request(app).post('/add').send(body);

  test('rejects missing data and unknown types', async () => {
    expect((await post([1]).expect(400)).body).toEqual({ error: 'No data given' });
    expect((await post({ type: 'foo' }).expect(400)).body).toEqual({ error: 'Invalid type specified.' });
  });

  test('adds a private catalog without fetching it', async () => {
    let inserted;
    mockQueries({
      'FROM catalogs WHERE slug': [],
      'INSERT INTO catalogs': (sql, params) => {
        inserted = { sql, params };
        return [{ ...PRIVATE_ROW, id: 99, slug: 'my-new-one', email: 'a@example.org' }];
      }
    });
    const res = await post({
      type: 'catalog',
      url: 'https://new.example.org/catalog.json',
      slug: 'my-new-one',
      title: 'My new catalog',
      summary: LONG_SUMMARY,
      access: 'private',
      accessInfo: LONG_SUMMARY + LONG_SUMMARY,
      email: 'a@example.org'
    }).expect(200);

    expect(safeFetchJson).not.toHaveBeenCalled();
    expect(res.body.id).toBe(99);
    expect(res.body).not.toHaveProperty('email');
    expect(inserted.sql).toMatch(/INSERT INTO catalogs \(slug, url, title, summary, access, access_info, email, is_api/);
    expect(inserted.params).toContain('a@example.org');
  });

  test('fetches public catalogs and skips length limits for values taken from the source', async () => {
    safeFetchJson.mockResolvedValue({
      url: 'https://api.example.org/',
      data: { id: 'x', title: 'X', description: 'Short', links: [] }
    });
    mockQueries({
      'FROM catalogs WHERE slug': [],
      'INSERT INTO catalogs': (sql, params) => [{ ...CATALOG_ROW, id: 100, slug: params[0], title: params[2] }]
    });
    const res = await post({
      type: 'api',
      url: 'https://api.example.org/',
      slug: 'example-api',
      title: 'X',
      summary: 'Short'
    }).expect(200);
    expect(res.body.title).toBe('X');
    expect(safeFetchJson).toHaveBeenCalledWith('https://api.example.org/', expect.any(Object));
  });

  test('rejects unreachable public catalogs', async () => {
    safeFetchJson.mockRejectedValue(new FetchError('nope'));
    const res = await post({
      type: 'catalog',
      url: 'https://down.example.org/',
      slug: 'down',
      title: 'Down catalog',
      summary: LONG_SUMMARY
    }).expect(400);
    expect(res.body.error).toBe('The URL given returned an error. Is this a private Catalog or API?');
  });

  test('rejects URLs that are not http(s) or point to internal hosts', async () => {
    for (const url of ['ftp://example.org/', 'http://127.0.0.1/', 'not a url']) {
      const res = await post({ type: 'ecosystem', url, title: 'Tool', summary: LONG_SUMMARY, categories: ['CLI'] });
      expect(res.status).toBe(400);
      expect(res.body.error).toBe('URL is invalid');
    }
  });

  test('validates ecosystem entries', async () => {
    const base = { type: 'ecosystem', url: 'https://tool.example.org', title: 'Tool', summary: LONG_SUMMARY };
    expect((await post({ ...base, categories: ['Foo'] }).expect(400)).body.error).toBe('Category "Foo" is invalid');
    expect((await post({ ...base, categories: [] }).expect(400)).body.error).toBe('At least one category is required');
    expect((await post({ ...base, categories: ['CLI'], language: 'Klingon' }).expect(400)).body.error).toBe(
      'Programming Language "Klingon" is invalid'
    );
    expect((await post({ ...base, categories: ['CLI'], summary: 'short' }).expect(400)).body.error).toBe(
      'Summary must be at least 50 characters, is 5 characters'
    );
  });

  test('validates tutorials and lower-cases tags', async () => {
    let params;
    mockQueries({
      'INSERT INTO tutorials': (sql, p) => {
        params = p;
        return [{ ...TUTORIAL_ROW, id: 5 }];
      }
    });
    const base = { type: 'tutorial', url: 'https://tut.example.org', title: 'Tutorial', summary: LONG_SUMMARY };
    expect((await post({ ...base, tags: ['py'], language: 'xx' }).expect(400)).body.error).toBe(
      'Language "xx" is invalid'
    );
    await post({ ...base, tags: ['Python'], language: 'en' }).expect(200);
    expect(params).toContainEqual(['python']);
  });

  test('rejects duplicates (case, whitespace, "-" and "_" are ignored)', async () => {
    const res = await post({
      type: 'tutorial',
      url: 'https://EXAMPLE.org/tutorial',
      title: 'Something else',
      summary: LONG_SUMMARY,
      tags: ['py'],
      language: 'en'
    }).expect(400);
    expect(res.body.error).toMatch(/already been submitted/);
  });

  test('rejects existing slugs and invalid slugs', async () => {
    const base = {
      type: 'catalog',
      url: 'https://unique.example.org/',
      title: 'Unique title',
      summary: LONG_SUMMARY,
      access: 'private',
      accessInfo: LONG_SUMMARY + LONG_SUMMARY
    };
    expect((await post({ ...base, slug: 'earth-search' }).expect(400)).body.error).toMatch(/slug exists/);
    expect((await post({ ...base, slug: 'Bad_Slug' }).expect(400)).body.error).toMatch(/Slug must only contain/);
    expect((await post({ ...base, slug: null }).expect(400)).body.error).toMatch(/at least 3 characters/);
  });

  test('database errors on insert return the generic message of the original API', async () => {
    mockQueries({
      'INSERT INTO ecosystem': () => {
        const err = new Error('Database query failed: duplicate key');
        err.originalError = { constraint: 'ecosystem_pkey' };
        throw err;
      }
    });
    const res = await post({
      type: 'ecosystem',
      url: 'https://new-tool.example.org',
      title: 'New tool',
      summary: LONG_SUMMARY,
      categories: ['CLI']
    }).expect(400);
    expect(res.body.error).toBe('Adding to the ecosystem database failed. Please contact us for details.');
  });
});

describe('GET /proxy', () => {
  test('rejects missing or malformed query strings', async () => {
    expect((await request(app).get('/proxy').expect(400)).body).toEqual({ error: 'Query string invalid' });
    expect((await request(app).get('/proxy?a&b').expect(400)).body).toEqual({ error: 'Query string invalid' });
    expect(safeFetchJson).not.toHaveBeenCalled();
  });

  test('rewrites navigation links through the proxy, resolving relative hrefs', async () => {
    safeFetchJson.mockResolvedValue({
      url: 'https://data.example.org/stac/catalog.json',
      data: {
        stac_version: '1.0.0',
        id: 'cat',
        links: [
          { rel: 'self', href: 'https://data.example.org/stac/catalog.json' },
          { rel: 'child', href: './sub/catalog.json' },
          { rel: 'license', href: 'https://example.org/license' }
        ]
      }
    });
    const target = 'https://data.example.org/stac/catalog.json?a=1&b=2';
    const res = await request(app)
      .get(`/proxy?${encodeURIComponent(target)}`)
      .set('Host', 'api.test')
      .expect(200);

    expect(safeFetchJson).toHaveBeenCalledWith(target, expect.any(Object));
    const [self, child, license] = res.body.links;
    expect(self.href).toBe(`http://api.test/proxy?${encodeURIComponent('https://data.example.org/stac/catalog.json')}`);
    expect(child.href).toBe(
      `http://api.test/proxy?${encodeURIComponent('https://data.example.org/stac/sub/catalog.json')}`
    );
    expect(license.href).toBe('https://example.org/license');
  });

  test('does not allow prototype pollution through proxied JSON', async () => {
    safeFetchJson.mockResolvedValue({
      url: 'https://data.example.org/',
      data: JSON.parse('{"stac_version":"1.0.0","links":[],"__proto__":{"polluted":true}}')
    });
    await request(app).get(`/proxy?${encodeURIComponent('https://data.example.org/')}`).expect(200);
    expect({}.polluted).toBeUndefined();
  });

  test('rejects non-STAC responses and fetch errors', async () => {
    safeFetchJson.mockResolvedValueOnce({ url: 'https://x.example.org/', data: { foo: 1 } });
    expect((await request(app).get('/proxy?https%3A%2F%2Fx.example.org%2F').expect(400)).body).toEqual({
      error: 'Proxy only supports valid STAC'
    });

    safeFetchJson.mockRejectedValueOnce(new FetchError("Access to host '127.0.0.1' is not allowed"));
    expect((await request(app).get('/proxy?http%3A%2F%2F127.0.0.1%2F').expect(400)).body).toEqual({
      error: "Access to host '127.0.0.1' is not allowed"
    });
  });
});

describe('STAC representation of registered catalogs', () => {
  test('landing page links the index catalog as child', async () => {
    const res = await request(app).get('/').set('Host', 'api.test').expect(200);
    expect(res.body.links).toContainEqual(
      expect.objectContaining({ rel: 'child', href: 'http://api.test/index/catalogs' })
    );
    expect(res.body.links).toContainEqual(expect.objectContaining({ rel: 'related', href: 'http://api.test/catalogs' }));
  });

  test('GET /index/catalogs is a STAC Catalog with one child per registered catalog', async () => {
    const res = await request(app).get('/index/catalogs').set('Host', 'api.test').expect(200);
    expect(res.body).toMatchObject({ type: 'Catalog', stac_version: '1.0.0', id: 'stac-index-catalogs' });
    expect(typeof res.body.description).toBe('string');
    const children = res.body.links.filter(l => l.rel === 'child').map(l => l.href);
    expect(children).toEqual(['http://api.test/index/catalogs/earth-search', 'http://api.test/index/catalogs/secret']);
  });

  test('GET /index/catalogs/:slug is a STAC Catalog linking the source and harvested collections', async () => {
    const res = await request(app).get('/index/catalogs/earth-search').set('Host', 'api.test').expect(200);
    expect(res.body).toMatchObject({
      type: 'Catalog',
      stac_version: '1.0.0',
      id: 'earth-search',
      title: 'Earth Search',
      description: CATALOG_ROW.summary,
      'stac_index:is_api': true,
      'stac_index:access': 'public'
    });
    const byRel = rel => res.body.links.filter(l => l.rel === rel).map(l => l.href);
    expect(byRel('self')).toEqual(['http://api.test/index/catalogs/earth-search']);
    expect(byRel('root')).toEqual(['http://api.test']);
    expect(byRel('parent')).toEqual(['http://api.test/index/catalogs']);
    expect(byRel('via')).toEqual([CATALOG_ROW.url]);
    expect(byRel('child')).toEqual(['http://api.test/collections/earth-search_sentinel-2-l2a']);

    const collectionQuery = query.mock.calls.find(([sql]) => sql.includes('FROM collection'));
    expect(collectionQuery[1]).toEqual([
      'earth-search',
      CATALOG_ROW.url,
      'earth-search_',
      'https://earth-search.aws.element84.com/v1/'
    ]);
  });

  test('collections without slug prefix are assigned via the URL they were crawled from', async () => {
    const STATIC = {
      ...CATALOG_ROW,
      slug: 'static-cat',
      url: 'https://data.example.org/stac/catalog.json',
      is_api: false
    };
    const NESTED = { ...STATIC, id: 4, slug: 'nested-cat', url: 'https://data.example.org/stac/sub/catalog.json' };
    mockQueries({
      'FROM catalogs WHERE slug': (sql, params) => [STATIC, NESTED].filter(r => r.slug === params[0]),
      'SELECT slug, url FROM catalogs': [STATIC, NESTED, CATALOG_ROW],
      'FROM collection': [
        // slug prefix of this catalog -> included
        { stac_id: 'static-cat_a', title: 'A', source_url: 'https://elsewhere.example.org/a.json' },
        // no slug prefix, below the catalog's folder -> included
        { stac_id: 'b', title: 'B', source_url: 'https://data.example.org/stac/b/collection.json' },
        // no slug prefix, but below the more specific nested catalog -> excluded
        { stac_id: 'c', title: 'C', source_url: 'https://data.example.org/stac/sub/c/collection.json' },
        // prefixed with another catalog's slug -> excluded
        { stac_id: 'earth-search_d', title: 'D', source_url: 'https://data.example.org/stac/d/collection.json' }
      ]
    });

    const res = await request(app).get('/index/catalogs/static-cat').set('Host', 'api.test').expect(200);
    const children = res.body.links.filter(l => l.rel === 'child').map(l => l.href);
    expect(children).toEqual(['http://api.test/collections/static-cat_a', 'http://api.test/collections/b']);

    const collectionQuery = query.mock.calls.find(([sql]) => sql.includes('FROM collection'));
    expect(collectionQuery[1]).toEqual([
      'static-cat',
      STATIC.url,
      'static-cat_',
      'https://data.example.org/stac/'
    ]);
  });

  test('collections linked via crawllog_catalog_id are included regardless of id and URL', async () => {
    mockQueries({
      'FROM collection': [
        // crawled from this catalog, but hosted elsewhere and without slug prefix
        { stac_id: 'mirror', title: 'Mirror', source_url: 'https://cdn.other.org/mirror.json', linked: true },
        // linked to this catalog although the id looks like another catalog's
        { stac_id: 'secret_x', title: 'X', source_url: 'https://cdn.other.org/x.json', linked: true }
      ]
    });
    const res = await request(app).get('/index/catalogs/earth-search').set('Host', 'api.test').expect(200);
    const children = res.body.links.filter(l => l.rel === 'child').map(l => l.href);
    expect(children).toEqual(['http://api.test/collections/mirror', 'http://api.test/collections/secret_x']);

    // Links to other catalogs exclude a collection from the fallbacks (done in SQL)
    const [sql] = query.mock.calls.find(([q]) => q.includes('FROM collection'));
    expect(sql).toMatch(/crawllog_catalog_id IS NULL/);
  });

  test('getCatalogBaseUrl derives the folder of static catalogs and the root of APIs', () => {
    const { getCatalogBaseUrl } = require('../utils/legacyData');
    expect(getCatalogBaseUrl('https://x.org/stac/catalog.json')).toBe('https://x.org/stac/');
    expect(getCatalogBaseUrl('https://x.org/api/stac/v1')).toBe('https://x.org/api/stac/v1/');
    expect(getCatalogBaseUrl('https://x.org/v1/')).toBe('https://x.org/v1/');
    expect(getCatalogBaseUrl('https://x.org/v1?token=1#a')).toBe('https://x.org/v1/');
    expect(getCatalogBaseUrl('not a url')).toBeNull();
  });

  test('GET /index/catalogs/:slug returns a STAC API 404 for unknown slugs', async () => {
    const res = await request(app).get('/index/catalogs/unknown').expect(404);
    expect(res.body.code).toBe('NotFound');
    expect(res.body.description).toMatch(/unknown/);
  });
});
