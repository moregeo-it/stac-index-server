const http = require('http');
const https = require('https');
const dns = require('dns');
const net = require('net');

/**
 * Outbound HTTP client for user-supplied URLs (GET /proxy, POST /add).
 *
 * Guards against server-side request forgery (SSRF):
 * - only http: and https: URLs
 * - the target address is checked against private, loopback, link-local and
 *   other non-public ranges. The check runs inside the socket's DNS lookup, so
 *   the address that is validated is the address that is connected to (no
 *   DNS-rebinding window). IP literals are checked directly.
 * - redirects are followed manually (max. MAX_REDIRECTS) and every hop is
 *   validated again
 * - overall timeout and maximum response size
 */

const MAX_REDIRECTS = 5;

const BLOCKED = new net.BlockList();
[
  ['0.0.0.0', 8], // "this" network
  ['10.0.0.0', 8], // private
  ['100.64.0.0', 10], // carrier-grade NAT
  ['127.0.0.0', 8], // loopback
  ['169.254.0.0', 16], // link-local (incl. cloud metadata 169.254.169.254)
  ['172.16.0.0', 12], // private
  ['192.0.0.0', 24], // IETF protocol assignments
  ['192.0.2.0', 24], // TEST-NET-1
  ['192.168.0.0', 16], // private
  ['198.18.0.0', 15], // benchmarking
  ['198.51.100.0', 24], // TEST-NET-2
  ['203.0.113.0', 24], // TEST-NET-3
  ['224.0.0.0', 4], // multicast
  ['240.0.0.0', 4] // reserved + broadcast
].forEach(([net4, prefix]) => BLOCKED.addSubnet(net4, prefix, 'ipv4'));
[
  ['::', 128], // unspecified
  ['::1', 128], // loopback
  // IPv4-mapped addresses (::ffff:a.b.c.d) need no rule: BlockList checks them
  // against the IPv4 rules above. A "::ffff:0:0/96" rule would block all IPv4.
  ['64:ff9b::', 96], // NAT64 (would bypass the IPv4 checks)
  ['2001:db8::', 32], // documentation
  ['fc00::', 7], // unique local
  ['fe80::', 10], // link-local
  ['ff00::', 8] // multicast
].forEach(([net6, prefix]) => BLOCKED.addSubnet(net6, prefix, 'ipv6'));

class FetchError extends Error {}

// Replaceable in tests only, see setAddressCheckForTests()
let addressCheck = isBlockedAddress;

/**
 * @param {string} address - IPv4 or IPv6 address
 * @returns {boolean} True if the address must not be contacted
 */
function isBlockedAddress(address) {
  const family = net.isIP(address);
  if (family === 4) return BLOCKED.check(address, 'ipv4');
  if (family === 6) return BLOCKED.check(address, 'ipv6');
  return true;
}

/**
 * dns.lookup replacement that rejects non-public addresses.
 * Supports both call styles used by net.connect (with and without `all`).
 */
function guardedLookup(hostname, options, callback) {
  if (typeof options === 'function') {
    callback = options;
    options = {};
  }
  dns.lookup(hostname, { ...options, all: true }, (err, addresses) => {
    if (err) return callback(err);
    if (!addresses.length || addresses.some(a => addressCheck(a.address))) {
      return callback(new FetchError(`Access to host '${hostname}' is not allowed`));
    }
    if (options.all) return callback(null, addresses);
    return callback(null, addresses[0].address, addresses[0].family);
  });
}

/**
 * Parses and validates a URL for outbound requests.
 *
 * @param {string} value - URL
 * @returns {URL} Parsed URL
 * @throws {FetchError} If the URL is invalid, not http(s) or points to a blocked IP literal
 */
function checkTargetUrl(value) {
  let url;
  try {
    url = new URL(value);
  } catch {
    throw new FetchError('URL is invalid');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new FetchError('Only http and https URLs are supported');
  }
  if (url.username || url.password) {
    throw new FetchError('URLs with credentials are not supported');
  }
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) && addressCheck(host)) {
    throw new FetchError(`Access to host '${url.hostname}' is not allowed`);
  }
  return url;
}

function requestOnce(url, { headers, maxBytes, signal }) {
  return new Promise((resolve, reject) => {
    const client = url.protocol === 'https:' ? https : http;
    const req = client.request(
      url,
      { method: 'GET', headers, lookup: guardedLookup, agent: false, signal },
      res => {
        const declared = parseInt(res.headers['content-length'], 10);
        if (declared > maxBytes) {
          res.destroy();
          return reject(new FetchError(`Response is larger than ${maxBytes} bytes`));
        }
        // Redirect bodies are irrelevant, only the Location header is used
        if (res.statusCode >= 300 && res.statusCode < 400) {
          res.resume();
          return resolve({ status: res.statusCode, headers: res.headers, body: Buffer.alloc(0) });
        }
        const chunks = [];
        let size = 0;
        res.on('data', chunk => {
          size += chunk.length;
          if (size > maxBytes) {
            res.destroy();
            reject(new FetchError(`Response is larger than ${maxBytes} bytes`));
            return;
          }
          chunks.push(chunk);
        });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
        res.on('error', reject);
      }
    );
    req.on('error', reject);
    req.end();
  });
}

/**
 * GETs a URL with SSRF protection, timeout and size limit.
 *
 * @param {string} value - Absolute http(s) URL
 * @param {Object} [options]
 * @param {number} [options.timeout=5000] - Total time for all redirects in ms
 * @param {number} [options.maxBytes=1048576] - Maximum response body size
 * @param {Object} [options.headers] - Request headers
 * @returns {Promise<{status: number, url: string, headers: Object, body: Buffer}>}
 *   Final response; `url` is the URL after following redirects
 */
async function safeFetch(value, { timeout = 5000, maxBytes = 1024 * 1024, headers = {} } = {}) {
  const signal = AbortSignal.timeout(timeout);
  let url = checkTargetUrl(value);
  try {
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
      const res = await requestOnce(url, {
        headers: { 'User-Agent': 'STAC Index', ...headers },
        maxBytes,
        signal
      });
      if (res.status >= 300 && res.status < 400 && res.headers.location) {
        url = checkTargetUrl(new URL(res.headers.location, url).href);
        continue;
      }
      return { ...res, url: url.href };
    }
  } catch (err) {
    if (signal.aborted) {
      throw new FetchError(`Request timed out after ${timeout} ms`);
    }
    throw err;
  }
  throw new FetchError('Too many redirects');
}

/**
 * GETs a URL (see safeFetch) and parses the response as JSON.
 *
 * @returns {Promise<{url: string, data: *}>} Final URL and parsed body
 * @throws {FetchError} On non-2xx status or invalid JSON
 */
async function safeFetchJson(value, options = {}) {
  const res = await safeFetch(value, { ...options, headers: { Accept: 'application/json', ...options.headers } });
  if (res.status < 200 || res.status >= 300) {
    throw new FetchError(`Request failed with status code ${res.status}`);
  }
  try {
    return { url: res.url, data: JSON.parse(res.body.toString('utf8')) };
  } catch {
    throw new FetchError('Response is not valid JSON');
  }
}

/**
 * Test hook: replaces the address check, e.g. to allow a local test server.
 * Call without arguments to restore the default.
 *
 * @param {function(string): boolean} [fn] - Returns true for blocked addresses
 */
function setAddressCheckForTests(fn = isBlockedAddress) {
  addressCheck = fn;
}

module.exports = { safeFetch, safeFetchJson, isBlockedAddress, checkTargetUrl, FetchError, setAddressCheckForTests };
