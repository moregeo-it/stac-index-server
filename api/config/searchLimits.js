/**
 * Limits of the collection search (GET /collections?limit=...).
 *
 * MAX_SEARCH_LIMIT (env) sets the largest "limit" a client may request.
 * It is read on every call, so tests and the queryables/OpenAPI output always
 * reflect the current environment.
 */

/** Used when MAX_SEARCH_LIMIT is not set or invalid */
const DEFAULT_MAX_SEARCH_LIMIT = 500;

/** Page size when the request has no "limit" */
const DEFAULT_SEARCH_LIMIT = 10;

/**
 * @returns {number} Largest allowed "limit" (positive integer)
 */
function getMaxSearchLimit() {
  const raw = process.env.MAX_SEARCH_LIMIT;
  if (raw === undefined || String(raw).trim() === '') return DEFAULT_MAX_SEARCH_LIMIT;

  const value = Number(String(raw).trim());
  if (!Number.isInteger(value) || value < 1) {
    // Invalid configuration must not open up or break the search: fall back to the default
    return DEFAULT_MAX_SEARCH_LIMIT;
  }
  return value;
}

/**
 * @returns {number} Page size used without "limit" (never above the maximum)
 */
function getDefaultSearchLimit() {
  return Math.min(DEFAULT_SEARCH_LIMIT, getMaxSearchLimit());
}

module.exports = {
  DEFAULT_MAX_SEARCH_LIMIT,
  DEFAULT_SEARCH_LIMIT,
  getMaxSearchLimit,
  getDefaultSearchLimit
};
