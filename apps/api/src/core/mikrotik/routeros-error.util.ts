/**
 * Structured classification of RouterOS duplicate-resource error responses.
 *
 * RouterOS wordings differ per resource type and per transport (API/REST),
 * e.g. `failure: pool with such name exists`, `already have bridge with this
 * name`, `failure: already have user profile with this name`. A single brittle
 * regular expression cannot cover them and silently drops real duplicates.
 *
 * Classification is only the FIRST step: a duplicate error must always be
 * reconciled against a fresh router read before it may be treated as success
 * (see verifyDuplicateResolution / reconcileExistingObject).
 */
export interface DuplicateErrorClassification {
  isDuplicate: boolean;
  /** Stable identifier of the matched variant (for structured logs). */
  variant?: string;
  /** Best-effort resource hint derived from the message (e.g. 'pool'). */
  resourceHint?: string;
}

interface DuplicateVariant {
  pattern: RegExp;
  variant: string;
  resourceHint?: string;
}

/**
 * Known real RouterOS duplicate responses. Ordered from most specific to
 * most generic so the recorded variant stays precise.
 */
const DUPLICATE_VARIANTS: DuplicateVariant[] = [
  {
    pattern: /pool with such name exists/i,
    variant: 'POOL_WITH_SUCH_NAME_EXISTS',
    resourceHint: 'pool',
  },
  {
    pattern: /\bwith such name exists\b/i,
    variant: 'WITH_SUCH_NAME_EXISTS',
  },
  {
    pattern: /\balready exists\b/i,
    variant: 'ALREADY_EXISTS',
  },
  {
    pattern: /\balready have\b/i,
    variant: 'ALREADY_HAVE',
  },
  {
    pattern: /\balready has\b/i,
    variant: 'ALREADY_HAS',
  },
  {
    pattern: /failure:\s*already\b/i,
    variant: 'FAILURE_ALREADY',
  },
  {
    pattern: /\bduplicate address\b/i,
    variant: 'DUPLICATE_ADDRESS',
    resourceHint: 'address',
  },
];

/**
 * Classifies a raw RouterOS/API error message. Never throws; unknown messages
 * are simply not duplicates.
 */
export function classifyRouterOsDuplicateError(
  message: string | null | undefined,
): DuplicateErrorClassification {
  if (!message) return { isDuplicate: false };
  for (const entry of DUPLICATE_VARIANTS) {
    if (entry.pattern.test(message)) {
      return {
        isDuplicate: true,
        variant: entry.variant,
        ...(entry.resourceHint ? { resourceHint: entry.resourceHint } : {}),
      };
    }
  }
  return { isDuplicate: false };
}

/** Convenience boolean form used at executor call sites. */
export function isDuplicateResourceError(message: string | null | undefined): boolean {
  return classifyRouterOsDuplicateError(message).isDuplicate;
}
