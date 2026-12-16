/**
 * IPv4 range math for RouterOS `/ip/pool` ranges.
 *
 * RouterOS pool ranges are comma-separated tokens of the forms:
 *   `10.5.50.10`            (single address)
 *   `10.5.50.10-10.5.50.254` (inclusive interval)
 *   `10.0.0.0/24`           (CIDR block — accepted defensively)
 *
 * All comparisons happen on inclusive 32-bit integer intervals so boundary
 * addresses, network addresses and partially overlapping pools are detected
 * correctly. Unparseable input is reported instead of silently ignored:
 * callers must fail closed rather than assume "no overlap".
 */
export interface IpInterval {
  start: number;
  end: number;
  /** Original token, for conflict messages. */
  token: string;
}

export interface ParsedRangeList {
  intervals: IpInterval[];
  /** Tokens that could not be parsed (state cannot be proven). */
  invalid: string[];
}

const IPV4_RE = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/;

/** Converts a dotted-quad IPv4 literal to an unsigned 32-bit integer. */
export function ipToUint32(ip: string): number | null {
  const m = IPV4_RE.exec(ip.trim());
  if (!m) return null;
  let value = 0;
  for (let i = 1; i <= 4; i++) {
    const octet = Number(m[i]);
    if (!Number.isInteger(octet) || octet < 0 || octet > 255) return null;
    // Reject non-canonical forms such as leading zeros (010) to avoid ambiguity.
    if (m[i].length > 1 && m[i].startsWith('0')) return null;
    value = (value << 8) | octet;
  }
  return value >>> 0;
}

/** Parses a single IP or CIDR token into an inclusive interval. */
export function parseIpv4Token(token: string): IpInterval | null {
  const raw = token.trim();
  if (!raw) return null;

  const slash = raw.indexOf('/');
  if (slash >= 0) {
    const base = ipToUint32(raw.slice(0, slash));
    const prefix = Number(raw.slice(slash + 1));
    if (base === null || !Number.isInteger(prefix) || prefix < 0 || prefix > 32) return null;
    if (prefix === 0) return { start: 0, end: 0xffffffff, token: raw };
    const mask = (~((1 << (32 - prefix)) - 1)) >>> 0;
    const start = (base & mask) >>> 0;
    const end = (start | (~mask >>> 0)) >>> 0;
    return { start, end, token: raw };
  }

  const single = ipToUint32(raw);
  if (single === null) return null;
  return { start: single, end: single, token: raw };
}

/**
 * Parses a full RouterOS ranges string. Invalid tokens are collected in
 * `invalid` so callers can fail closed instead of assuming they are harmless.
 */
export function parseRouterOsRangeList(ranges: string | null | undefined): ParsedRangeList {
  const intervals: IpInterval[] = [];
  const invalid: string[] = [];
  if (!ranges || !ranges.trim()) return { intervals, invalid };

  for (const part of ranges.split(',')) {
    const token = part.trim();
    if (!token) continue;
    const dash = token.indexOf('-', 1); // allow leading '-' only as part of an IP? no: IPs never start with '-'
    if (dash > 0) {
      const start = ipToUint32(token.slice(0, dash));
      const end = ipToUint32(token.slice(dash + 1));
      if (start === null || end === null || start > end) {
        invalid.push(token);
        continue;
      }
      intervals.push({ start, end, token });
      continue;
    }
    const parsed = parseIpv4Token(token);
    if (!parsed) {
      invalid.push(token);
      continue;
    }
    intervals.push(parsed);
  }
  return { intervals, invalid };
}

/** Inclusive-interval overlap test (shared boundaries count as overlap). */
export function intervalsOverlap(a: IpInterval, b: IpInterval): boolean {
  return a.start <= b.end && b.start <= a.end;
}

/**
 * Canonical comparison of two interval sets: order- and segmentation-
 * insensitive. Overlapping or adjacent intervals are merged first, so the
 * same address set written in two notations — e.g. `10-200,201-254` vs
 * `10-254` — compares equal (the raw segmentation is not part of the set).
 */
export function intervalSetsEqual(a: IpInterval[], b: IpInterval[]): boolean {
  const left = mergeIntervals(a);
  const right = mergeIntervals(b);
  if (left.length !== right.length) return false;
  const key = (i: IpInterval) => `${i.start}-${i.end}`;
  const leftKeys = left.map(key);
  const rightKeys = right.map(key);
  return leftKeys.every((v, idx) => v === rightKeys[idx]);
}

/** Sorts intervals and merges overlapping/adjacent ones into canonical form. */
function mergeIntervals(intervals: IpInterval[]): IpInterval[] {
  const sorted = [...intervals].sort((x, y) => x.start - y.start || x.end - y.end);
  const merged: IpInterval[] = [];
  for (const iv of sorted) {
    const last = merged[merged.length - 1];
    if (last && iv.start <= last.end + 1) {
      if (iv.end > last.end) last.end = iv.end;
    } else {
      merged.push({ ...iv });
    }
  }
  return merged;
}

/**
 * True when the two range strings describe exactly the same address set.
 * Invalid tokens on either side mean "cannot prove equality" -> false.
 */
export function routerOsRangesEqual(
  a: string | null | undefined,
  b: string | null | undefined,
): boolean {
  const left = parseRouterOsRangeList(a);
  const right = parseRouterOsRangeList(b);
  if (left.invalid.length > 0 || right.invalid.length > 0) return false;
  return intervalSetsEqual(left.intervals, right.intervals);
}

export interface OverlapCandidate {
  name?: string;
  ranges?: string;
}

/**
 * Finds the first existing pool whose ranges overlap the target intervals.
 * Unparseable existing ranges are reported as conflicts too: without parsing
 * we cannot prove non-overlap, so creation must fail closed.
 */
export function findOverlappingPool(
  pools: OverlapCandidate[],
  target: IpInterval[],
  excludeName?: string,
): { name: string; token: string; unparseable: boolean } | null {
  for (const pool of pools) {
    if (excludeName && pool.name === excludeName) continue;
    const parsed = parseRouterOsRangeList(pool.ranges);
    if (parsed.invalid.length > 0) {
      return {
        name: pool.name || '(بدون اسم)',
        token: parsed.invalid.join(','),
        unparseable: true,
      };
    }
    for (const existing of parsed.intervals) {
      for (const want of target) {
        if (intervalsOverlap(existing, want)) {
          return { name: pool.name || '(بدون اسم)', token: existing.token, unparseable: false };
        }
      }
    }
  }
  return null;
}
