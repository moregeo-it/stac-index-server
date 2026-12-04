const express = require('express');
const router = express.Router();
const data = require('../utils/legacyData');
const { getBaseUrl } = require('../utils/baseUrl');
const { ErrorResponses } = require('../utils/errorResponse');

/**
 * STAC representation of the catalogs and APIs registered in the STAC Index.
 *
 * The legacy endpoints /catalogs and /catalogs/:slug keep their original
 * (non-STAC) format for backward compatibility. These endpoints expose the same
 * entries as valid STAC Catalogs, linked from the landing page via rel="child":
 *
 * GET /index/catalogs        Catalog with one "child" link per registered catalog/API
 * GET /index/catalogs/:slug  Catalog for one registered catalog/API, with a "via"
 *                            link to the original and "child" links to the
 *                            collections the crawler harvested from it
 *
 * Index-specific fields are prefixed with "stac_index:".
 */

const STAC_VERSION = '1.0.0';
const JSON_TYPE = 'application/json';

router.get('/', async (req, res, next) => {
  try {
    const baseUrl = getBaseUrl(req);
    const catalogs = await data.getCatalogs();
    res.json({
      type: 'Catalog',
      stac_version: STAC_VERSION,
      id: 'stac-index-catalogs',
      title: 'STAC Catalogs and APIs',
      description: 'All STAC Catalogs and APIs registered in the STAC Index.',
      links: [
        { rel: 'self', href: `${baseUrl}/index/catalogs`, type: JSON_TYPE },
        { rel: 'root', href: baseUrl, type: JSON_TYPE, title: 'STAC Index' },
        { rel: 'parent', href: baseUrl, type: JSON_TYPE, title: 'STAC Index' },
        {
          rel: 'alternate',
          href: `${baseUrl}/catalogs`,
          type: JSON_TYPE,
          title: 'Registered catalogs and APIs (legacy STAC Index format)'
        },
        ...catalogs.map(c => ({
          rel: 'child',
          href: `${baseUrl}/index/catalogs/${encodeURIComponent(c.slug)}`,
          type: JSON_TYPE,
          title: c.title
        }))
      ]
    });
  } catch (err) {
    next(err);
  }
});

router.get('/:slug', async (req, res, next) => {
  try {
    const slug = req.params.slug;
    const catalog = await data.getCatalog(slug);
    if (!catalog) {
      return res
        .status(404)
        .json(ErrorResponses.notFound(`Catalog with slug '${slug}' doesn't exist`, req.requestId, req.originalUrl));
    }

    const baseUrl = getBaseUrl(req);
    const selfUrl = `${baseUrl}/index/catalogs/${encodeURIComponent(slug)}`;
    const collections = await data.getCollectionsOfCatalog(catalog);

    res.json({
      type: 'Catalog',
      stac_version: STAC_VERSION,
      id: catalog.slug,
      title: catalog.title,
      description: catalog.summary,
      created: toIso(catalog.created),
      updated: toIso(catalog.updated),
      'stac_index:url': catalog.url,
      'stac_index:is_api': catalog.isApi,
      'stac_index:access': catalog.access,
      'stac_index:access_info': catalog.accessInfo,
      links: [
        { rel: 'self', href: selfUrl, type: JSON_TYPE },
        { rel: 'root', href: baseUrl, type: JSON_TYPE, title: 'STAC Index' },
        { rel: 'parent', href: `${baseUrl}/index/catalogs`, type: JSON_TYPE, title: 'STAC Catalogs and APIs' },
        {
          rel: 'via',
          href: catalog.url,
          type: JSON_TYPE,
          title: catalog.isApi ? 'Original STAC API' : 'Original STAC Catalog'
        },
        {
          rel: 'alternate',
          href: `${baseUrl}/catalogs/${encodeURIComponent(slug)}`,
          type: JSON_TYPE,
          title: 'This entry in the legacy STAC Index format'
        },
        ...collections.map(c => ({
          rel: 'child',
          href: `${baseUrl}/collections/${encodeURIComponent(c.stac_id)}`,
          type: JSON_TYPE,
          ...(c.title ? { title: c.title } : {})
        }))
      ]
    });
  } catch (err) {
    next(err);
  }
});

function toIso(value) {
  return value instanceof Date ? value.toISOString() : value;
}

module.exports = router;
