/**
 * Single shared source of truth for the DEFAULT resource identities created
 * by each provisioning flow.
 *
 * IMPORTANT — cross-flow compatibility is PROPERTY-based, never name-based:
 *   * the SMART auto-provisioning flow uses {@link SMART_RESOURCE_DEFAULTS}
 *     (canonical names from the production reference script);
 *   * the ADVANCED (manual) provisioning flow uses
 *     {@link ADVANCED_RESOURCE_DEFAULTS}.
 *
 * A router programmed by the advanced flow carries `hs-pool-sudafi` /
 * `dhcp-sudafi` / `hsp-sudafi` / `hs-sudafi`, while the smart flow looks for
 * `HOTSPOT` / `Mikrotik` / `Mikrotik`. Both are legitimate owners of the same
 * segment: the smart planner decides REUSE from live properties (exact pool
 * range, target-bridge binding, hotspot-address/dns-name/html-directory,
 * interface+profile+pool) and then REFERENCES the existing resource under its
 * REAL name. Names here are only fallback identifiers for resources this
 * system itself creates — they are NEVER used to prove ownership, and no
 * legacy resource is ever renamed to match them.
 */

import { CANONICAL_DEFAULTS } from './canonical-scripts';

/** Default identities used by the SMART auto-provisioning flow. */
export const SMART_RESOURCE_DEFAULTS = {
  BRIDGE_NAME: CANONICAL_DEFAULTS.BRIDGE_NAME,
  POOL_NAME: CANONICAL_DEFAULTS.POOL_NAME,
  DHCP_SERVER_NAME: CANONICAL_DEFAULTS.DHCP_SERVER_NAME,
  HOTSPOT_PROFILE_NAME: CANONICAL_DEFAULTS.HOTSPOT_PROFILE_NAME,
  HOTSPOT_SERVER_NAME: CANONICAL_DEFAULTS.HOTSPOT_SERVER_NAME,
  USER_PROFILE_NAME: CANONICAL_DEFAULTS.USER_PROFILE_NAME,
} as const;

/**
 * Default identities used by the ADVANCED (manual) provisioning flow.
 * These names already exist in the field on customer routers — they must
 * never be renamed, deleted or "aligned" by any other flow.
 */
export const ADVANCED_RESOURCE_DEFAULTS = {
  POOL_NAME: 'hs-pool-sudafi',
  DHCP_SERVER_NAME: 'dhcp-sudafi',
  HOTSPOT_PROFILE_NAME: 'hsp-sudafi',
  HOTSPOT_SERVER_NAME: 'hs-sudafi',
} as const;
