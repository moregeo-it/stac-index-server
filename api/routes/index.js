const express = require('express');
const router = express.Router();
const { CONFORMANCE_URIS } = require('../config/conformanceURIS');
const { getBaseUrl } = require('../utils/baseUrl');

/**
 * GET /
 * STAC API Landing Page
 * Returns basic information about the API and available endpoints
 * Source: https://docs.ogc.org/cs/25-005/25-005.html
 */
router.get('/', (req, res) => {
  const baseUrl = getBaseUrl(req);
  
  res.json({
    type: 'Catalog',
    id: 'stac-index',
    title: 'STAC Index',
    description: 'A centralized platform for managing, indexing, and providing STAC Collection metadata from distributed catalogs and APIs.',
    stac_version: '1.0.0',
    conformsTo: CONFORMANCE_URIS,
    links: [
      {
        rel: 'self',
        href: baseUrl,
        type: 'application/json',
        title: 'STAC Index Landing Page'
      },
      {
        rel: 'root',
        href: baseUrl,
        type: 'application/json',
        title: 'STAC Index root catalog'
      },
      {
        rel: 'conformance',
        href: `${baseUrl}/conformance`,
        type: 'application/json',
        title: 'STAC/OGC conformance classes'
      },
      {
        rel: 'data',
        href: `${baseUrl}/collections`,
        type: 'application/json',
        title: 'STAC Collections'
      },
      {
        rel: 'child',
        href: `${baseUrl}/index/catalogs`,
        type: 'application/json',
        title: 'STAC Catalogs and APIs registered in the STAC Index'
      },
      // Legacy STAC Index endpoints (non-STAC JSON, kept for backward compatibility)
      {
        rel: 'related',
        href: `${baseUrl}/catalogs`,
        type: 'application/json',
        title: 'Registered catalogs and APIs (legacy STAC Index format)'
      },
      {
        rel: 'related',
        href: `${baseUrl}/ecosystem`,
        type: 'application/json',
        title: 'STAC ecosystem: software and tools (legacy STAC Index format)'
      },
      {
        rel: 'related',
        href: `${baseUrl}/tutorials`,
        type: 'application/json',
        title: 'STAC tutorials (legacy STAC Index format)'
      },
      {
        rel: 'health', // Health check endpoint
        href: `${baseUrl}/health`,
        type: 'application/json',
        title: 'Health Check'
      },
      {
        rel: 'queryables',
        href: `${baseUrl}/collection-queryables`, //updated path
        type: 'application/schema+json',
        title: 'Queryables for Collections'
      },
      {
        rel: 'service-doc', // This should be the Swagger UI or similar
        href: `${baseUrl}/api-docs`,
        type: 'text/html',
        title: 'API documentation'
      },
      {
        rel: 'service-desc', // This should point to the OpenAPI spec (machine-readable)
        href: `${baseUrl}/openapi.json`,
        type: 'application/vnd.oai.openapi+json;version=3.0',
        title: 'OpenAPI specification'
      },
      {
        rel: 'service-desc',
        href: `${baseUrl}/openapi.yaml`,
        type: 'application/vnd.oai.openapi;version=3.0',
        title: 'OpenAPI specification (YAML)'
      },
    ]
  });
});

module.exports = router;
