/**
 * Explicit per-collection discovery read state.
 *
 * The provisioning engine must never confuse "the router has no objects in
 * this collection" with "we could not read this collection". A collection is
 * only authoritative for creation decisions when its read actually succeeded:
 *
 *  - 'OK'       -> the read succeeded (the list may be empty: proven absence).
 *  - 'FAILED'   -> the read was attempted and failed (state UNKNOWN).
 *  - 'NOT_READ' -> the read was never attempted / not carried by this snapshot.
 *
 * Only 'OK' authorizes proving that a unique resource is absent.
 */
export type CollectionReadState = 'OK' | 'FAILED' | 'NOT_READ';

export type CollectionReadMap = Record<string, CollectionReadState>;

const VALID_STATES: ReadonlySet<string> = new Set<CollectionReadState>([
  'OK',
  'FAILED',
  'NOT_READ',
]);

/**
 * Validates an untrusted value (DTO / client snapshot field) into a read map.
 * Unknown or malformed entries are dropped so they can never be mistaken for
 * a successful read. Returns undefined when nothing usable is present.
 */
export function normalizeCollectionReads(raw: unknown): CollectionReadMap | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const out: CollectionReadMap = {};
  let sawAny = false;
  for (const [key, value] of Object.entries(raw as Record<string, unknown>)) {
    if (typeof value !== 'string' || !VALID_STATES.has(value)) continue;
    out[key] = value as CollectionReadState;
    sawAny = true;
  }
  return sawAny ? out : undefined;
}

/** Reads the state of one collection; missing/unknown keys are NOT_READ. */
export function readStateOf(
  reads: CollectionReadMap | undefined,
  collection: string,
): CollectionReadState {
  if (!reads) return 'NOT_READ';
  const value = reads[collection];
  return value === 'OK' || value === 'FAILED' ? value : 'NOT_READ';
}

/** True only when the collection was positively proven to have been read. */
export function isCollectionReadAuthoritative(
  reads: CollectionReadMap | undefined,
  collection: string,
): boolean {
  return readStateOf(reads, collection) === 'OK';
}

/**
 * Resolver for discovery SNAPSHOTS (`RouterDiscoverySnapshot` and friends):
 *  1. explicit `collectionReads` metadata on the snapshot always wins;
 *  2. legacy snapshots without metadata fall back to field presence — an
 *     array field means "carried by the snapshot" (pre-metadata
 *     compatibility), a missing field is NEVER treated as proven absence.
 */
export function resolveSnapshotCollectionRead(
  snapshot: unknown,
  collection: string,
): CollectionReadState {
  if (!snapshot || typeof snapshot !== 'object') return 'NOT_READ';
  const asRecord = snapshot as { collectionReads?: CollectionReadMap; [key: string]: unknown };
  if (asRecord.collectionReads) return readStateOf(asRecord.collectionReads, collection);
  return Array.isArray(asRecord[collection]) ? 'OK' : 'NOT_READ';
}

/**
 * Report-level accessor used by smart-path consumers.
 *
 *  1. Explicit per-collection metadata (new snapshots) always wins.
 *  2. Legacy reports built before this metadata existed fall back to field
 *     presence: an array field means "carried by the report" (pre-metadata
 *     compatibility), a missing field is never treated as proven absence.
 */
export function resolveReportCollectionReads(
  report: unknown,
  collection: string,
): CollectionReadState {
  if (!report || typeof report !== 'object') return 'NOT_READ';
  const asRecord = report as {
    discoveryCompleteness?: { collectionReads?: CollectionReadMap };
    [key: string]: unknown;
  };
  const explicit = asRecord.discoveryCompleteness?.collectionReads;
  if (explicit) return readStateOf(explicit, collection);
  return Array.isArray(asRecord[collection]) ? 'OK' : 'NOT_READ';
}
