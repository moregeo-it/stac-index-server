const express = require('express');
const router = express.Router();
const data = require('../utils/legacyData');
const { safeFetchJson } = require('../utils/safeFetch');
const { getBaseUrl } = require('../utils/baseUrl');
const { logError } = require('../utils/logger');

/**
 * Legacy STAC Index endpoints (previously served by
 * https://github.com/moregeo-it/stac-index/blob/master/server/src/server.js
 * at https://stacindex.org/api).
 *
 * Paths, response bodies and the error format ({ "error": "..." }) are kept
 * unchanged for backward compatibility. The STAC representation of the
 * registered catalogs is served separately, see routes/indexCatalogs.js.
 *
 * GET  /catalogs           All registered catalogs and APIs
 * GET  /catalogs/:slug     A single catalog/API
 * GET  /ecosystem          Software & tools
 * GET  /tutorials          Tutorials
 * GET  /newest             The 3 newest entries of each list
 * GET  /languages          Programming languages for ecosystem submissions
 * GET  /spoken_languages   Spoken languages for tutorial submissions
 * GET  /tags               Tutorial tags
 * GET  /proxy?<url>        CORS proxy for STAC Catalogs/APIs
 * GET  /sitemap.xml        Sitemap of the STAC Index website
 * POST /add                Submit a catalog, API, ecosystem entry or tutorial
 */

// Link relations that are rewritten to go through the proxy
const PROXY_LINK_RELS = ['child', 'collection', 'data', 'item', 'items', 'parent', 'root', 'self'];

const PROXY_FETCH_OPTIONS = {
  timeout: parseInt(process.env.PROXY_TIMEOUT, 10) || 5000,
  maxBytes: parseInt(process.env.PROXY_MAX_BYTES, 10) || 1024 * 1024
};

// Public URL of the STAC Index website (not the API), used for the sitemap
const SITE_URL = (process.env.SITE_URL || 'https://stacindex.org').replace(/\/+$/, '');

const wrap = handler => (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);

router.get(
  '/catalogs',
  wrap(async (req, res) => {
    res.json(await data.getCatalogs());
  })
);

router.get(
  '/catalogs/:slug',
  wrap(async (req, res) => {
    const slug = req.params.slug;
    const catalog = await data.getCatalog(slug);
    if (catalog) {
      res.json(catalog);
    } else {
      res.status(404).json({ error: `Catalog with slug '${slug}' doesn't exist` });
    }
  })
);

router.get(
  '/ecosystem',
  wrap(async (req, res) => {
    res.json(await data.getEcosystem());
  })
);

router.get(
  '/tutorials',
  wrap(async (req, res) => {
    res.json(await data.getTutorials());
  })
);

router.get(
  '/newest',
  wrap(async (req, res) => {
    res.json(await data.getNewest());
  })
);

router.get('/languages', (req, res) => {
  res.json(data.getLanguages());
});

router.get('/spoken_languages', (req, res) => {
  res.json(data.getSpokenLanguages());
});

router.get('/tags', (req, res) => {
  res.json(data.getTutorialTags());
});

router.post(
  '/add',
  wrap(async (req, res) => {
    const body = req.body;
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return res.status(400).json({ error: 'No data given' });
    }
    switch (body.type) {
      case 'api':
      case 'catalog':
        return res.json(await data.addCatalog({ ...body, isApi: body.type === 'api' }));
      case 'ecosystem':
        return res.json(await data.addEcosystem(body));
      case 'tutorial':
        return res.json(await data.addTutorial(body));
      default:
        return res.status(400).json({ error: 'Invalid type specified.' });
    }
  })
);

/**
 * Extracts the target URL of /proxy?<url-encoded URL>.
 * The raw query string is used instead of req.query, because the query parser
 * would split or restructure URLs that contain "&", "=", "[" or ".".
 */
function getProxyTarget(req) {
  const index = req.originalUrl.indexOf('?');
  if (index === -1) return null;
  let raw = req.originalUrl.slice(index + 1);
  if (raw.endsWith('=')) raw = raw.slice(0, -1); // "?<url>=" as produced by some clients
  if (!raw || raw.includes('&') || raw.includes('=')) return null;
  try {
    return decodeURIComponent(raw);
  } catch {
    return null;
  }
}

/**
 * Rewrites the links of a STAC object so that they go through the proxy.
 * Relative hrefs are resolved against the URL the object was loaded from.
 * Returns a new object, the input is not modified.
 */
function proxyLinks(value, sourceUrl, proxyBase) {
  if (Array.isArray(value)) {
    return value.map(v => proxyLinks(v, sourceUrl, proxyBase));
  }
  if (!value || typeof value !== 'object') {
    return value;
  }
  return Object.fromEntries(
    Object.entries(value).map(([key, val]) => {
      if (key === 'links' && Array.isArray(val)) {
        return [key, val.map(link => proxyLink(link, sourceUrl, proxyBase))];
      }
      return [key, proxyLinks(val, sourceUrl, proxyBase)];
    })
  );
}

function proxyLink(link, sourceUrl, proxyBase) {
  if (!link || typeof link !== 'object' || typeof link.href !== 'string' || !PROXY_LINK_RELS.includes(link.rel)) {
    return link;
  }
  let absolute;
  try {
    absolute = new URL(link.href, sourceUrl);
  } catch {
    return link;
  }
  if (absolute.protocol !== 'http:' && absolute.protocol !== 'https:') {
    return link;
  }
  return { ...link, href: `${proxyBase}/proxy?${encodeURIComponent(absolute.href)}` };
}

router.get(
  '/proxy',
  wrap(async (req, res) => {
    const target = getProxyTarget(req);
    if (!target) {
      return res.status(400).json({ error: 'Query string invalid' });
    }
    let result;
    try {
      result = await safeFetchJson(target, PROXY_FETCH_OPTIONS);
    } catch (error) {
      return res.status(400).json({ error: error.message });
    }
    const body = result.data;
    if (
      !body ||
      typeof body !== 'object' ||
      Array.isArray(body) ||
      (typeof body.stac_version !== 'string' && !Array.isArray(body.links))
    ) {
      return res.status(400).json({ error: 'Proxy only supports valid STAC' });
    }
    res.json(proxyLinks(body, result.url, getBaseUrl(req)));
  })
);

const escapeXml = str =>
  String(str).replace(/[<>&'"]/g, c => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]);

router.get(
  '/sitemap.xml',
  wrap(async (req, res) => {
    const urls = [
      ['/', 1.0, 'hourly'],
      ['/contact', 0, 'monthly'],
      ['/privacy', 0, 'monthly'],
      ['/add', 0, 'monthly'],
      ['/catalogs', 0.5, 'daily'],
      ['/ecosystem', 0.5, 'daily'],
      ['/tutorials', 0.5, 'daily']
    ];
    const catalogs = await data.getCatalogs();
    catalogs.forEach(c => urls.push([`/catalogs/${c.slug}`, 0.8, 'weekly']));

    const xml = urls
      .map(
        ([path, priority, freq]) =>
          `\t<url><loc>${escapeXml(SITE_URL + path)}</loc><priority>${priority}</priority><changefreq>${freq}</changefreq></url>`
      )
      .join('\n');
    res.set('Content-Type', 'application/xml');
    res.send(
      `<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance" xsi:schemaLocation="http://www.sitemaps.org/schemas/sitemap/0.9 http://www.sitemaps.org/schemas/sitemap/0.9/sitemap.xsd">\n${xml}\n</urlset>`
    );
  })
);

// Legacy error format: { "error": "<message>" }
// eslint-disable-next-line no-unused-vars
router.use((err, req, res, next) => {
  if (err instanceof data.ValidationError) {
    return res.status(400).json({ error: err.message });
  }
  logError(err, { requestId: req.requestId, path: req.originalUrl });
  res.status(500).json({ error: 'Internal Server Error' });
});

module.exports = router;
