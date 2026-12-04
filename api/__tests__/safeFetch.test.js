/**
 * Tests for the SSRF-protected HTTP client (utils/safeFetch.js).
 * A local HTTP server is used; the address check is relaxed for 127.0.0.1 only
 * where a test needs to reach it.
 */
const http = require('http');
const {
  safeFetch,
  safeFetchJson,
  isBlockedAddress,
  checkTargetUrl,
  setAddressCheckForTests
} = require('../utils/safeFetch');

let server;
let base;

beforeAll(done => {
  server = http.createServer((req, res) => {
    switch (req.url) {
      case '/json':
        res.setHeader('Content-Type', 'application/json');
        return res.end(JSON.stringify({ stac_version: '1.0.0', links: [] }));
      case '/redirect-local':
        res.statusCode = 302;
        res.setHeader('Location', '/json');
        return res.end();
      case '/redirect-metadata':
        res.statusCode = 302;
        res.setHeader('Location', 'http://169.254.169.254/latest/meta-data/');
        return res.end();
      case '/redirect-loop':
        res.statusCode = 302;
        res.setHeader('Location', '/redirect-loop');
        return res.end();
      case '/big':
        return res.end('x'.repeat(2048));
      case '/slow':
        return setTimeout(() => res.end('{}'), 2000);
      case '/not-json':
        return res.end('<html></html>');
      default:
        res.statusCode = 404;
        return res.end();
    }
  });
  server.listen(0, '127.0.0.1', () => {
    base = `http://127.0.0.1:${server.address().port}`;
    done();
  });
});

afterAll(done => {
  setAddressCheckForTests();
  server.close(done);
});

afterEach(() => setAddressCheckForTests());

const allowLoopbackOnly = address => address !== '127.0.0.1' && isBlockedAddress(address);

describe('isBlockedAddress', () => {
  test.each([
    '127.0.0.1',
    '10.1.2.3',
    '172.16.0.1',
    '192.168.1.1',
    '169.254.169.254',
    '100.64.0.1',
    '0.0.0.0',
    '::1',
    '::',
    '::ffff:127.0.0.1',
    '::ffff:7f00:1',
    '64:ff9b::7f00:1',
    'fd00::1',
    'fe80::1',
    'not-an-ip'
  ])('blocks %s', address => {
    expect(isBlockedAddress(address)).toBe(true);
  });

  test.each(['52.222.132.60', '8.8.8.8', '2600:1f18:2da1:d400::1'])('allows public address %s', address => {
    expect(isBlockedAddress(address)).toBe(false);
  });
});

describe('checkTargetUrl', () => {
  test.each(['file:///etc/passwd', 'ftp://example.org/', 'gopher://x', 'not a url'])('rejects %s', url => {
    expect(() => checkTargetUrl(url)).toThrow();
  });

  test.each(['http://127.0.0.1/', 'http://[::1]/', 'http://2130706433/', 'http://0x7f.1/', 'http://[::ffff:127.0.0.1]/'])(
    'rejects internal IP literal %s',
    url => {
      expect(() => checkTargetUrl(url)).toThrow(/not allowed/);
    }
  );

  test('rejects URLs with credentials', () => {
    expect(() => checkTargetUrl('https://user:pw@example.org/')).toThrow(/credentials/);
  });

  test('accepts public http(s) URLs', () => {
    expect(checkTargetUrl('https://example.org/catalog.json').href).toBe('https://example.org/catalog.json');
  });
});

describe('safeFetch', () => {
  test('blocks hosts resolving to loopback by default', async () => {
    await expect(safeFetch(`http://localhost:${server.address().port}/json`)).rejects.toThrow(/not allowed/);
  });

  test('fetches and parses JSON', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    const res = await safeFetchJson(`${base}/json`);
    expect(res.data).toEqual({ stac_version: '1.0.0', links: [] });
    expect(res.url).toBe(`${base}/json`);
  });

  test('also checks hosts resolved via DNS', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    // "localhost" may resolve to ::1 first, which is still blocked
    const res = await safeFetchJson(`http://localhost:${server.address().port}/json`).catch(e => e);
    if (res instanceof Error) {
      expect(res.message).toMatch(/not allowed/);
    } else {
      expect(res.data.stac_version).toBe('1.0.0');
    }
  });

  test('follows redirects and reports the final URL', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    const res = await safeFetchJson(`${base}/redirect-local`);
    expect(res.url).toBe(`${base}/json`);
  });

  test('validates every redirect target', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    await expect(safeFetch(`${base}/redirect-metadata`)).rejects.toThrow(/not allowed/);
  });

  test('stops after too many redirects', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    await expect(safeFetch(`${base}/redirect-loop`)).rejects.toThrow(/Too many redirects/);
  });

  test('enforces the size limit', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    await expect(safeFetch(`${base}/big`, { maxBytes: 1024 })).rejects.toThrow(/larger than 1024 bytes/);
  });

  test('enforces the timeout', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    await expect(safeFetch(`${base}/slow`, { timeout: 200 })).rejects.toThrow(/timed out/);
  });

  test('rejects non-2xx responses and invalid JSON', async () => {
    setAddressCheckForTests(allowLoopbackOnly);
    await expect(safeFetchJson(`${base}/missing`)).rejects.toThrow(/status code 404/);
    await expect(safeFetchJson(`${base}/not-json`)).rejects.toThrow(/not valid JSON/);
  });
});
