import { classifyRouterOsDuplicateError, isDuplicateResourceError } from './routeros-error.util';

/**
 * Regressions for the production defect: `failure: pool with such name exists`
 * was NOT matched by the old inline regex (`already exists|already have|
 * failure: already`), so a real duplicate was either retried blindly or
 * reported as an opaque failure. Every RouterOS wording must be classified so
 * the executor can reconcile it with a fresh read instead of guessing.
 */
describe('classifyRouterOsDuplicateError (RouterOS duplicate taxonomy)', () => {
  it('classifies the exact production wording that the old regex missed', () => {
    const result = classifyRouterOsDuplicateError('failure: pool with such name exists');

    expect(result.isDuplicate).toBe(true);
    expect(result.variant).toBe('POOL_WITH_SUCH_NAME_EXISTS');
    expect(result.resourceHint).toBe('pool');
  });

  it.each([
    ['failure: pool with such name exists', 'POOL_WITH_SUCH_NAME_EXISTS', 'pool'],
    ['failure: with such name exists', 'WITH_SUCH_NAME_EXISTS', undefined],
    ['failure: already exists', 'ALREADY_EXISTS', undefined],
    ['failure: already have bridge with this name', 'ALREADY_HAVE', undefined],
    ['failure: already has interface with this name', 'ALREADY_HAS', undefined],
    ['failure: already user', 'FAILURE_ALREADY', undefined],
    ['failure: duplicate address', 'DUPLICATE_ADDRESS', 'address'],
  ])('classifies %j as %s', (message, variant, resourceHint) => {
    const result = classifyRouterOsDuplicateError(message);

    expect(result.isDuplicate).toBe(true);
    expect(result.variant).toBe(variant);
    expect(result.resourceHint).toBe(resourceHint);
  });

  it('is case-insensitive across all known wordings', () => {
    expect(isDuplicateResourceError('FAILURE: POOL WITH SUCH NAME EXISTS')).toBe(true);
    expect(isDuplicateResourceError('Already Have Bridge With This Name')).toBe(true);
    expect(isDuplicateResourceError('Failure: Duplicate Address')).toBe(true);
  });

  it('never classifies ordinary failures, timeouts or unknown messages as duplicates', () => {
    const nonDuplicates = [
      'failure: permission denied',
      'failure: no such item',
      'failure: input does not match any value',
      'expected end of command (line 1 column 12)',
      'failure: not permitted (needs to be run by user with write policy)',
      'timeout waiting for response',
      'failure: pool with such name locked', // near-miss wording, must not match
      'connection refused',
    ];

    for (const message of nonDuplicates) {
      expect(classifyRouterOsDuplicateError(message)).toEqual({ isDuplicate: false });
    }
  });

  it('handles null, undefined and empty messages without throwing', () => {
    expect(classifyRouterOsDuplicateError(null)).toEqual({ isDuplicate: false });
    expect(classifyRouterOsDuplicateError(undefined)).toEqual({ isDuplicate: false });
    expect(classifyRouterOsDuplicateError('')).toEqual({ isDuplicate: false });
    expect(isDuplicateResourceError(null)).toBe(false);
  });
});
