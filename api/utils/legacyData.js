const { query } = require('../db/db_APIconnection');
const { safeFetchJson, checkTargetUrl } = require('./safeFetch');
const { logError } = require('./logger');

/**
 * Data access and validation for the legacy STAC Index endpoints
 * (/catalogs, /ecosystem, /tutorials, /newest, POST /add, ...).
 *
 * Ported from https://github.com/moregeo-it/stac-index/blob/master/server/src/data.js
 * Response objects and validation rules are kept identical so existing clients
 * (stacindex.org website, crawler, third-party scripts) continue to work.
 */

const CATEGORIES = [
  'API',
  'CLI',
  'Client',
  'Data Creation',
  'Data Processing',
  'Other',
  'Server',
  'Static',
  'Validation',
  'Visualization'
];

const VALID_ACCESS = ['public', 'protected', 'private'];

const EMAIL_REGEXP =
  // eslint-disable-next-line no-useless-escape
  /^(([^<>()\[\]\.,;:\s@\"]+(\.[^<>()\[\]\.,;:\s@\"]+)*)|(\".+\"))@(([^<>()[\]\.,;:\s@\"]+\.)+[^<>()[\]\.,;:\s@\"]{2,})$/i;

// Columns returned to clients, in the order of the original API. "email" is never returned.
const CATALOG_COLUMNS = 'id, url, slug, title, summary, access, access_info, is_api, created, updated';
const ECOSYSTEM_COLUMNS = 'id, url, title, summary, categories, created, updated, language';
const TUTORIAL_COLUMNS = 'id, url, title, summary, tags, created, updated, language';

// Max. size and time for fetching a catalog that is submitted via POST /add
const SUBMIT_FETCH_OPTIONS = { timeout: 10000, maxBytes: 5 * 1024 * 1024 };

/** Error with a message that is safe to return to the client (HTTP 400). */
class ValidationError extends Error {
  constructor(message) {
    super(message);
    this.status = 400;
  }
}

let programmingLanguages = null;
let spokenLanguages = null;

/** @returns {string[]} Programming languages accepted for ecosystem entries */
function getLanguages() {
  if (!programmingLanguages) {
    const list = require('list-of-programming-languages');
    programmingLanguages = list.itemListElement.map(item => item.item.name);
    programmingLanguages.push('Web');
    programmingLanguages.push('Other');
    programmingLanguages.push('PureScript'); // See https://github.com/stac-utils/stac-index/issues/16
    programmingLanguages.sort();
  }
  return programmingLanguages;
}

/** @returns {{code: string, name: string}[]} Spoken languages (ISO 639-1) for tutorials */
function getSpokenLanguages() {
  if (!spokenLanguages) {
    const map = require('language-name-map/map');
    spokenLanguages = Object.keys(map).map(code => ({ code, name: map[code].name }));
    spokenLanguages.sort((a, b) => a.name.localeCompare(b.name));
  }
  return spokenLanguages;
}

/** @returns {string[]} Tutorial tags */
function getTutorialTags() {
  return CATEGORIES.map(c => c.toLowerCase());
}

// ---------------------------------------------------------------------------
// Row formatting (identical to the original "upgrade*" functions)
// ---------------------------------------------------------------------------

function formatCatalog(row) {
  return {
    id: row.id,
    url: row.url,
    slug: row.slug,
    title: row.title,
    summary: row.summary,
    access: row.access,
    created: row.created,
    updated: row.updated,
    // Legacy "isPrivate" flag for external APIs
    isPrivate: row.access !== 'public',
    isApi: row.is_api,
    accessInfo: row.access_info
  };
}

function formatEcosystem(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    summary: row.summary,
    categories: row.categories,
    created: row.created,
    updated: row.updated,
    language: row.language
  };
}

function formatTutorial(row) {
  return {
    id: row.id,
    url: row.url,
    title: row.title,
    summary: row.summary,
    tags: row.tags,
    created: row.created,
    updated: row.updated,
    language: row.language
  };
}

// ---------------------------------------------------------------------------
// Reading
// ---------------------------------------------------------------------------

async function getCatalogs() {
  const res = await query(`SELECT ${CATALOG_COLUMNS} FROM catalogs ORDER BY title ASC`);
  return res.rows.map(formatCatalog);
}

async function getCatalog(slug) {
  const res = await query(`SELECT ${CATALOG_COLUMNS} FROM catalogs WHERE slug = $1 LIMIT 1`, [slug]);
  return res.rows.length > 0 ? formatCatalog(res.rows[0]) : null;
}

async function getEcosystem() {
  const res = await query(`SELECT ${ECOSYSTEM_COLUMNS} FROM ecosystem ORDER BY title ASC`);
  return res.rows.map(formatEcosystem);
}

async function getTutorials() {
  const res = await query(`SELECT ${TUTORIAL_COLUMNS} FROM tutorials ORDER BY title ASC`);
  return res.rows.map(formatTutorial);
}

async function getNewest(recent = 3) {
  const newest = (columns, table) =>
    query(`SELECT ${columns} FROM ${table} ORDER BY created DESC LIMIT $1`, [recent]);
  const [ecosystem, data, tutorials] = await Promise.all([
    newest(ECOSYSTEM_COLUMNS, 'ecosystem'),
    newest(CATALOG_COLUMNS, 'catalogs'),
    newest(TUTORIAL_COLUMNS, 'tutorials')
  ]);
  return {
    ecosystem: ecosystem.rows.map(formatEcosystem),
    data: data.rows.map(formatCatalog),
    tutorials: tutorials.rows.map(formatTutorial)
  };
}

/**
 * Base "directory" of a catalog URL, used to match the URLs collections were crawled from.
 * Static catalogs: the folder of the catalog file ("https://x/stac/catalog.json" -> "https://x/stac/").
 * APIs: the API root ("https://x/api/v1" -> "https://x/api/v1/").
 *
 * @param {string} url - Catalog or API URL
 * @returns {string|null} Base URL with trailing slash, or null if the URL is invalid
 */
function getCatalogBaseUrl(url) {
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  parsed.search = '';
  parsed.hash = '';
  let path = parsed.pathname;
  const lastSegment = path.slice(path.lastIndexOf('/') + 1);
  if (lastSegment.includes('.')) {
    path = path.slice(0, path.lastIndexOf('/') + 1); // drop file name
  } else if (!path.endsWith('/')) {
    path += '/';
  }
  parsed.pathname = path;
  return parsed.href;
}

/**
 * Collections the crawler harvested from a catalog.
 *
 * 1. collection.crawllog_catalog_id (written by the crawler, see
 *    db/init/09_collection_catalog_link.sql) points to the crawl log entry of
 *    the catalog, which carries its slug and URL. This is exact and used first.
 *    Collections linked to another catalog are never assigned by 2. or 3.
 * For collections without that link (crawled before the column existed):
 * 2. The crawler generates ids as "<slug>_<collection id>" when it knows the
 *    catalog's slug - these belong to the catalog.
 * 3. Otherwise the id is just "<collection id>". Such collections are assigned
 *    via the URL they were crawled from (collection.source_url): it must be
 *    located below the catalog's base URL. If several registered catalogs match
 *    (nested catalogs), the most specific one wins. Collections whose id starts
 *    with another catalog's slug prefix are never assigned this way.
 *
 * @param {{slug: string, url: string}} catalog - Registered catalog
 * @returns {Promise<{stac_id: string, title: string|null}[]>}
 */
async function getCollectionsOfCatalog(catalog) {
  const slugPrefix = `${catalog.slug}_`;
  const base = getCatalogBaseUrl(catalog.url);

  const [collections, catalogs] = await Promise.all([
    query(
      `WITH own AS (
         SELECT id FROM crawllog_catalog WHERE slug = $1 OR source_url = $2
       )
       SELECT c.stac_id, c.title, c.source_url,
              COALESCE(c.crawllog_catalog_id IN (SELECT id FROM own), false) AS linked
       FROM collection c
       WHERE c.stac_id IS NOT NULL
         AND (
           c.crawllog_catalog_id IN (SELECT id FROM own)
           OR (
             c.crawllog_catalog_id IS NULL
             AND (starts_with(c.stac_id, $3) OR ($4::text IS NOT NULL AND starts_with(c.source_url, $4::text)))
           )
         )
       ORDER BY c.stac_id ASC`,
      [catalog.slug, catalog.url, slugPrefix, base]
    ),
    base ? query('SELECT slug, url FROM catalogs') : Promise.resolve({ rows: [] })
  ]);

  const others = catalogs.rows.filter(c => c.slug !== catalog.slug);
  const otherSlugPrefixes = others.map(c => `${c.slug}_`);
  const otherBases = others.map(c => getCatalogBaseUrl(c.url)).filter(Boolean);

  return collections.rows
    .filter(row => {
      if (row.linked || row.stac_id.startsWith(slugPrefix)) {
        return true;
      }
      // Fallback via source_url (the SQL already ensured it starts with `base`)
      if (otherSlugPrefixes.some(prefix => row.stac_id.startsWith(prefix))) {
        return false;
      }
      return !otherBases.some(
        other => other.length > base.length && other.startsWith(base) && row.source_url.startsWith(other)
      );
    })
    .map(({ stac_id, title }) => ({ stac_id, title }));
}

// ---------------------------------------------------------------------------
// Validation (rules of the original API)
// ---------------------------------------------------------------------------

function checkUrlFormat(url) {
  if (typeof url !== 'string') {
    throw new ValidationError('URL is invalid');
  }
  try {
    checkTargetUrl(url);
  } catch {
    throw new ValidationError('URL is invalid');
  }
  return url;
}

function checkSlug(slug) {
  const length = typeof slug === 'string' ? slug.length : 0;
  if (length < 3) {
    throw new ValidationError(`Slug must be at least 3 characters, is ${length} characters`);
  } else if (length > 50) {
    throw new ValidationError(`Slug must be no longer than 50 characters, is ${length} characters`);
  } else if (!/^[a-z0-9-]+$/.test(slug)) {
    throw new ValidationError('Slug must only contain the following characters: a-z, 0-9, -');
  }
  return slug;
}

function checkTitle(title, maxLength = 75, skipLimits = false) {
  if (typeof title !== 'string' || title.length === 0) {
    throw new ValidationError('Title is required');
  }
  if (skipLimits) {
    return title;
  }
  const length = title.length;
  if (length < 3) {
    throw new ValidationError(`Title must be at least 3 characters, is ${length} characters`);
  } else if (length > maxLength) {
    throw new ValidationError(`Title must be no longer than ${maxLength} characters, is ${length} characters`);
  }
  return title;
}

function checkSummary(summary, skipLimits = false) {
  if (typeof summary !== 'string' || summary.length === 0) {
    throw new ValidationError('Summary is required');
  }
  if (skipLimits) {
    return summary;
  }
  const length = summary.length;
  if (length < 50) {
    throw new ValidationError(`Summary must be at least 50 characters, is ${length} characters`);
  } else if (length > 500) {
    throw new ValidationError(`Summary must be no longer than 500 characters, is ${length} characters`);
  }
  return summary;
}

function checkAccess(access) {
  if (!VALID_ACCESS.includes(access)) {
    throw new ValidationError('Access must by one of `public`, `protected` or `private`');
  }
  return access;
}

function checkAccessInfo(access, accessInfo) {
  if (access === 'public') {
    return null;
  }
  const length = typeof accessInfo === 'string' ? accessInfo.length : 0;
  if (length < 100) {
    throw new ValidationError(`Access details must be at least 100 characters, is ${length} characters`);
  } else if (length > 1000) {
    throw new ValidationError(`Access details must be no longer than 1000 characters, is ${length} characters`);
  }
  return accessInfo;
}

function checkLanguage(lang) {
  if (typeof lang !== 'string' || lang.length === 0) {
    return null;
  }
  if (!getLanguages().includes(lang)) {
    throw new ValidationError(`Programming Language "${lang}" is invalid`);
  }
  return lang;
}

function checkSpokenLanguage(lang) {
  if (!getSpokenLanguages().find(l => l.code === lang)) {
    throw new ValidationError(`Language "${lang}" is invalid`);
  }
  return lang;
}

function checkTags(tags) {
  if (!Array.isArray(tags) || tags.length === 0) {
    throw new ValidationError('At least one tag is required');
  }
  return tags.map(tag => {
    if (typeof tag !== 'string') {
      throw new ValidationError('One of the tags is not a string');
    }
    if (tag.length < 2) {
      throw new ValidationError(`Tag "${tag}" must be at least 2 characters, is ${tag.length} characters`);
    }
    if (tag.length > 50) {
      throw new ValidationError(`Tag "${tag}" must be no longer than 50 characters, is ${tag.length} characters`);
    }
    return tag.toLowerCase();
  });
}

function checkCategories(categories) {
  if (!Array.isArray(categories) || categories.length === 0) {
    throw new ValidationError('At least one category is required');
  }
  const invalid = categories.find(cat => !CATEGORIES.includes(cat));
  if (invalid !== undefined) {
    throw new ValidationError(`Category "${invalid}" is invalid`);
  }
  return categories;
}

function checkEmail(email) {
  if (typeof email !== 'string' || email.length === 0) {
    return null;
  }
  if (!EMAIL_REGEXP.test(email)) {
    throw new ValidationError('Email is invalid');
  }
  return email;
}

/**
 * Rejects entries whose URL or title is (almost) identical to an existing one.
 * Whitespace, "-" and "_" are ignored, comparison is case-insensitive.
 */
async function checkDuplicates(table, url, title = null) {
  const res = await query(`SELECT url, title FROM ${table}`);
  const clean = str => str.toLowerCase().replace(/[\s\-_]/g, '');
  const cleanedUrl = clean(url);
  const cleanedTitle = typeof title === 'string' ? clean(title) : null;
  const similar = res.rows.some(
    row => clean(row.url) === cleanedUrl || (cleanedTitle !== null && clean(row.title) === cleanedTitle)
  );
  if (similar) {
    throw new ValidationError(
      'The given resource has already been submitted or the title or URL is very similar to another one.'
    );
  }
}

/**
 * Fetches a submitted catalog/API. Returns null if it is not reachable or not a STAC Catalog.
 */
async function fetchCatalog(url) {
  try {
    const { data } = await safeFetchJson(url, SUBMIT_FETCH_OPTIONS);
    if (
      data &&
      typeof data === 'object' &&
      !Array.isArray(data) &&
      typeof data.id === 'string' &&
      typeof data.description === 'string' &&
      Array.isArray(data.links)
    ) {
      return data;
    }
  } catch {
    // treated as unreachable
  }
  return null;
}

// ---------------------------------------------------------------------------
// Writing
// ---------------------------------------------------------------------------

/**
 * Inserts a row and returns it. Database errors are logged and turned into the
 * generic error message of the original API.
 */
async function insert(table, data, failureMessage) {
  const now = new Date();
  const row = { ...data, created: now, updated: now };
  const columns = Object.keys(row);
  const placeholders = columns.map((_, i) => `$${i + 1}`);
  try {
    const res = await query(
      `INSERT INTO ${table} (${columns.join(', ')}) VALUES (${placeholders.join(', ')}) RETURNING *`,
      Object.values(row)
    );
    return res.rows[0];
  } catch (error) {
    const constraint = error.originalError && error.originalError.constraint;
    if (constraint === `${table}_pkey`) {
      // Happens after importing rows with explicit ids without resetting the
      // identity sequence, see db/README.md ("Import data from the old STAC Index")
      logError(new Error(`Insert into ${table} failed: identity sequence is behind max(id)`), { constraint });
    } else {
      logError(error, { context: `legacy insert into ${table}` });
    }
    throw new ValidationError(failureMessage);
  }
}

async function addCatalog({ isApi, url, slug, title, summary, access = 'public', accessInfo = null, email = null }) {
  if (typeof isApi !== 'boolean') {
    isApi = false;
  }
  access = checkAccess(access);
  accessInfo = checkAccessInfo(access, accessInfo);
  url = checkUrlFormat(url);
  // Fetch the source catalog for public/protected entries. Values that are taken
  // verbatim from the catalog are pre-filled, so length limits don't apply to them.
  let source = null;
  if (access !== 'private') {
    source = await fetchCatalog(url);
    if (!source) {
      throw new ValidationError('The URL given returned an error. Is this a private Catalog or API?');
    }
  }
  slug = checkSlug(slug);
  title = checkTitle(title, 75, Boolean(source) && title === source.title);
  summary = checkSummary(summary, Boolean(source) && summary === source.description);
  email = checkEmail(email);
  await checkDuplicates('catalogs', url, title);
  if (await getCatalog(slug)) {
    throw new ValidationError('Another catalog with the given slug exists. Please choose a different slug.');
  }

  const row = await insert(
    'catalogs',
    { slug, url, title, summary, access, access_info: accessInfo, email, is_api: isApi },
    'Adding to the catalog database failed. Please contact us for details.'
  );
  return formatCatalog(row);
}

async function addEcosystem({ url, title, summary, categories = [], language = null, email = null }) {
  url = checkUrlFormat(url);
  title = checkTitle(title);
  summary = checkSummary(summary);
  categories = checkCategories(categories);
  language = checkLanguage(language);
  email = checkEmail(email);
  await checkDuplicates('ecosystem', url, title);

  const row = await insert(
    'ecosystem',
    { url, title, summary, categories, language, email },
    'Adding to the ecosystem database failed. Please contact us for details.'
  );
  return formatEcosystem(row);
}

async function addTutorial({ url, title, summary, language, tags = [], email = null }) {
  url = checkUrlFormat(url);
  title = checkTitle(title, 200);
  summary = checkSummary(summary);
  tags = checkTags(tags);
  language = checkSpokenLanguage(language);
  email = checkEmail(email);
  await checkDuplicates('tutorials', url, title);

  const row = await insert(
    'tutorials',
    { url, title, summary, tags, language, email },
    'Adding to the tutorial database failed. Please contact us for details.'
  );
  return formatTutorial(row);
}

module.exports = {
  CATEGORIES,
  ValidationError,
  getLanguages,
  getSpokenLanguages,
  getTutorialTags,
  getCatalogs,
  getCatalog,
  getEcosystem,
  getTutorials,
  getNewest,
  getCollectionsOfCatalog,
  getCatalogBaseUrl,
  addCatalog,
  addEcosystem,
  addTutorial
};
