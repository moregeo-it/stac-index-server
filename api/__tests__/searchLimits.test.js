/**
 * MAX_SEARCH_LIMIT (env) configures the largest "limit" of the collection search
 * in the validator, the queryables schema and the OpenAPI spec.
 */

const { getMaxSearchLimit, getDefaultSearchLimit } = require('../config/searchLimits');
const { validateLimit } = require('../validators/collectionSearchParams');
const { buildCollectionsQueryablesSchema } = require('../config/queryablesSchema');
const { loadOpenApiSpec } = require('../utils/openapi');

describe('MAX_SEARCH_LIMIT', () => {
  const original = process.env.MAX_SEARCH_LIMIT;

  afterEach(() => {
    if (original === undefined) delete process.env.MAX_SEARCH_LIMIT;
    else process.env.MAX_SEARCH_LIMIT = original;
  });

  test('defaults to 500 when unset', () => {
    delete process.env.MAX_SEARCH_LIMIT;
    expect(getMaxSearchLimit()).toBe(500);
    expect(validateLimit('500').valid).toBe(true);
    expect(validateLimit('501').valid).toBe(false);
  });

  test.each(['abc', '0', '-5', '12.5', ' '])('falls back to 500 for invalid value %p', value => {
    process.env.MAX_SEARCH_LIMIT = value;
    expect(getMaxSearchLimit()).toBe(500);
  });

  test('the validator uses the configured maximum', () => {
    process.env.MAX_SEARCH_LIMIT = '2000';
    expect(validateLimit('2000')).toEqual({ valid: true, normalized: 2000 });

    const tooLarge = validateLimit('2001');
    expect(tooLarge.valid).toBe(false);
    expect(tooLarge.error).toBe('Parameter "limit" must not exceed 2000');
  });

  test('the default page size never exceeds the maximum', () => {
    process.env.MAX_SEARCH_LIMIT = '5';
    expect(getDefaultSearchLimit()).toBe(5);
    expect(validateLimit(undefined)).toEqual({ valid: true, normalized: 5 });

    process.env.MAX_SEARCH_LIMIT = '100';
    expect(validateLimit(undefined)).toEqual({ valid: true, normalized: 10 });
  });

  test('queryables schema and OpenAPI spec show the configured maximum', () => {
    process.env.MAX_SEARCH_LIMIT = '750';

    const queryables = JSON.stringify(buildCollectionsQueryablesSchema('http://localhost:3000'));
    expect(queryables).toContain('"maximum":750');
    expect(queryables).toContain('1-750');

    const limitParam = loadOpenApiSpec().paths['/collections'].get.parameters
      .find(param => param.name === 'limit');
    expect(limitParam.schema.maximum).toBe(750);
    expect(limitParam.schema.default).toBe(10);
  });
});
