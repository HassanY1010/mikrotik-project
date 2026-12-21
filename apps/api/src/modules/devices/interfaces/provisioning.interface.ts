import {
  RouterInterfaceItem,
  RouterBridgeItem,
  RouterBridgePortItem,
  RouterIpAddressItem,
  RouterDhcpClientItem,
  RouterDhcpServerItem,
  RouterNatRuleItem,
  RouterRouteItem,
  RouterHotspotServerItem,
  RouterPppoeClientItem,
  RouterResource,
  HotspotUserItem,
} from '../../../core/mikrotik/interfaces/mikrotik-client.interface';
import type { CollectionReadMap } from '../../../core/discovery/collection-read.util';

export type ProvisioningTemplate = 'CLEAN_SETUP' | 'HOTSPOT_ON_EXISTING' | 'CUSTOM';
export type WanConnectionMode = 'DHCP' | 'PPPOE' | 'STATIC';

export interface WanConfig {
  interface: string;
  mode: WanConnectionMode;
  pppoeUser?: string;
  pppoePassword?: string;
  staticIp?: string; // e.g. 192.168.1.50/24
  staticGateway?: string; // e.g. 192.168.1.1
  staticDns?: string[]; // e.g. ['8.8.8.8', '1.1.1.1']
  enableNat?: boolean; // defaults to true
}

export interface LanConfig {
  bridgeName?: string; // e.g. bridge-hotspot
  memberInterfaces: string[]; // e.g. ['ether2', 'ether3', 'ether4', 'ether5']
  gatewayIp: string; // e.g. 10.5.50.1/24
  poolRange?: string; // e.g. 10.5.50.10-10.5.50.254
  dhcpLeaseTime?: string; // e.g. 1h
  dnsServers?: string[]; // e.g. ['10.5.50.1', '8.8.8.8']
}

export interface HotspotServerConfig {
  serverName?: string; // e.g. hs-sudafi
  profileName?: string; // e.g. hsp-sudafi
  dnsName?: string; // e.g. login.sudafi.net
  htmlDirectory?: string; // e.g. hotspot
  loginBy?: string; // e.g. http-chap,http-pap
  defaultRateLimit?: string; // e.g. 2M/5M
  defaultSessionTimeout?: string; // e.g. 1d
}

export type ProvisioningResourceState =
  | 'MISSING'
  | 'MATCHED'
  | 'DIFFERENT'
  | 'CONFLICT'
  | 'VERIFICATION_FAILED';

export interface PlannedResourceAudit {
  stage: string;
  resourceType: string;
  identifier: string;
  state: ProvisioningResourceState;
  action: 'CREATE' | 'USE_EXISTING' | 'UPDATE' | 'SKIP_CONFLICT';
  reason: string;
  previousValue?: string;
  desiredValue?: string;
  dependencies?: string[];
}

export interface RouterDiscoverySnapshot {
  resource: RouterResource;
  interfaces: RouterInterfaceItem[];
  bridges: RouterBridgeItem[];
  bridgePorts: RouterBridgePortItem[];
  ipAddresses: RouterIpAddressItem[];
  dhcpClients: RouterDhcpClientItem[];
  dhcpServers: RouterDhcpServerItem[];
  natRules: RouterNatRuleItem[];
  mangleRules?: Array<{ id?: string; chain?: string; action?: string; comment?: string; disabled?: boolean }>;
  filterRules?: Array<{ id?: string; chain?: string; action?: string; comment?: string; disabled?: boolean }>;
  hotspotUserProfiles?: Array<{ id?: string; name: string; sharedUsers?: number; rateLimit?: string; keepaliveTimeout?: string }>;
  pools?: Array<{ id?: string; name: string; ranges?: string; comment?: string; nextPool?: string }>;
  /**
   * PPPoE clients ALREADY present on the router (read during discovery).
   * Explicit per-collection evidence for the smart PPPoE planning gate.
   * Legacy snapshots WITHOUT this field stay fail-closed (NOT_READ) — the
   * absence of the field is never treated as a proven empty collection.
   */
  pppoeClients?: RouterPppoeClientItem[];
  dhcpNetworks?: Array<{ id?: string; address: string; gateway?: string; dnsServer?: string; comment?: string }>;
  hotspotServerProfiles?: Array<{ id?: string; name: string; hotspotAddress?: string; dnsName?: string; htmlDirectory?: string; loginBy?: string }>;
  dns?: { servers?: string[]; dynamicServers?: string[]; allowRemoteRequests?: boolean };
  /**
   * Walled-garden entries ALREADY present on the router (read during
   * discovery). Used to prove a rule is missing before adding it — the
   * provisioning step must never re-add an entry that already exists.
   * Absent = the list could NOT be read (then no walled-garden change is
   * emitted, because a change without a proven need is forbidden).
   */
  walledGarden?: {
    ip?: Array<{ id?: string; dstAddress?: string; action?: string; comment?: string }>;
    host?: Array<{ id?: string; dstHost?: string; action?: string; comment?: string }>;
  };
  activeHotspotSessionsCount?: number;
  activeDhcpLeasesCount?: number;
  routes: RouterRouteItem[];
  hotspotServers: RouterHotspotServerItem[];
  /**
   * GLOBAL Hotspot users (`/ip/hotspot/user`) carried by this snapshot.
   * `undefined` = not carried / not read (never "no users exist"): the
   * CLEAN_SETUP user-profile cleanup may only declare a profile unreferenced
   * after a proven 'OK' read of these rows (see collectionReads).
   */
  hotspotUsers?: HotspotUserItem[];
  /**
   * Authoritative per-collection read state ('OK' | 'FAILED' | 'NOT_READ')
   * captured while this snapshot was produced. Precedence when missing:
   * derived from field presence (an array field = proven read, a missing
   * field = NOT_READ). Only collections proven 'OK' may authorize planning
   * the creation of a unique resource — an empty array from a FAILED read is
   * never treated as proof of absence (see collection-read.util).
   */
  collectionReads?: CollectionReadMap;
}

export interface ProvisioningConflictResolutionOption {
  type: 'SELECT_HOST' | 'SELECT_INTERFACE';
  label: string;
  host?: string;
  interfaceName?: string;
}

export interface ProvisioningConflict {
  resource: string;
  existingValue: string;
  proposedValue: string;
  details: string;
  isOverridable?: boolean;
  resolutionOptions?: ProvisioningConflictResolutionOption[];
}

export interface ProvisioningWarning {
  type: string;
  severity: 'INFO' | 'WARNING' | 'CRITICAL';
  message: string;
  suggestedAction?: string;
}

export interface PlannedProvisioningStep {
  id: string;
  stage: string;
  title: string;
  description: string;
}

export interface SecurityPoliciesConfig {
  antiTethering?: boolean; // TTL Lock (new-ttl=1 on client downstream)
  clientIsolation?: boolean; // Bridge port horizon=1 (L2 isolation)
  protectManagementAccess?: boolean; // Drop Hotspot port 22,23,8291,8728,8729
  forceRouterDns?: boolean; // Redirect port 53 to router
  enforceSingleDevice?: boolean; // shared-users=1 + mac-cookie
  blockUnauthenticatedBypass?: boolean; // Drop unauthorized forward bypass
}

export interface SecurityPolicyReportItem {
  id: string;
  name: string;
  category: 'SHARING_PREVENTION' | 'ACCESS_CONTROL' | 'ACCOUNTING_PROTECTION';
  status: 'ACTIVE_ON_ROUTER' | 'PROPOSED' | 'DISABLED' | 'UNSUPPORTED';
  isSupported: boolean;
  description: string;
  realisticEffect: string; // What it can reliably prevent
  knownLimitations: string; // What cannot be guaranteed (e.g. rooted devices / L3 cloning)
}

export interface GeneratedCommandItem {
  stage: string;
  command: string;
  description?: string;
}

export interface ProvisioningPreviewResponse {
  template: ProvisioningTemplate;
  routerVersion: string;
  discovery: RouterDiscoverySnapshot;
  plannedSteps: PlannedProvisioningStep[];
  generatedCommands: GeneratedCommandItem[];
  resourceAudits?: PlannedResourceAudit[];
  warnings: ProvisioningWarning[];
  conflicts: ProvisioningConflict[];
  securityPoliciesReport: SecurityPolicyReportItem[];
  canProceed: boolean;
  requiresCleanConfirmation: boolean;
  backupRecommended?: boolean;
  planToken?: {
    tenantId: string;
    deviceId: string;
    /**
     * Router address (IP/hostname) the plan was signed for. Covered by the
     * Ed25519 signature; apply must refuse a plan signed for another host.
     */
    host?: string;
    sessionId?: string;
    snapshotHash?: string;
    commandsHash: string;
    expiresAt: string;
    canonicalPayload: string;
    signature: string;
    publicKey: string;
  };
}

export interface ExecutedStageLog {
  stage: string;
  command?: string;
  /**
   * COMMAND_SENT / COMMAND_ACCEPTED = the command reached the router but is
   * NOT proven applied. VERIFIED / SKIPPED_VERIFIED = a live read matches the
   * signed plan. FAILED = execution or verification failed. UNKNOWN = could
   * not be read/compared (never a success). SUCCESS is legacy-only.
   */
  status:
    | 'SUCCESS'
    | 'FAILED'
    | 'SKIPPED'
    | 'COMMAND_SENT'
    | 'COMMAND_ACCEPTED'
    | 'VERIFIED'
    | 'SKIPPED_VERIFIED'
    | 'UNKNOWN';
  action?: 'CREATED' | 'MATCHED_EXISTING' | 'UPDATED' | 'CONFLICT_BLOCKED' | 'FAILED' | 'SKIPPED' | 'VERIFIED';
  previousValue?: string;
  verified?: boolean;
  error?: string;
  timestamp: string;
}

/** One planned setting proven (or not) against a fresh read of the router. */
export interface ProvisioningCheck {
  key: string;
  label: string;
  state: 'VERIFIED' | 'FAILED' | 'UNKNOWN';
  detail: string;
  required?: boolean;
}

export interface ProvisioningVerificationResult {
  /** True ONLY when the explicit external internet probe succeeded. */
  internetReachable: boolean;
  wanConfigured: boolean;
  defaultRouteActive: boolean;
  hotspotOperational: boolean;
  pingPacketsReceived: number;
  securityPoliciesVerified: boolean;
  profileSpeedVerified?: boolean;
  portalFilesVerified?: boolean;
  overallStatus: 'VERIFIED_READY' | 'PARTIALLY_VERIFIED' | 'VERIFICATION_FAILED';
  diagnosticsMessage: string;
  /** Per-setting live checks derived from the signed plan (when reported). */
  checks?: ProvisioningCheck[];
  /**
   * INTERNET probe outcome (explicit external target only):
   * VERIFIED | FAILED | UNKNOWN — never assumed. `internetReachable` is true
   * only when this is VERIFIED; a gateway ping never raises it.
   */
  pingStatus?: 'VERIFIED' | 'FAILED' | 'UNKNOWN';
  pingDetail?: string;
  /**
   * GATEWAY probe outcome (first-hop reachability). Diagnostic only — it is
   * reported separately and is never merged into `internetReachable`.
   */
  gatewayReachable?: boolean;
  gatewayPingStatus?: 'VERIFIED' | 'FAILED' | 'UNKNOWN';
  gatewayPingDetail?: string;
  /** false when any required check FAILED or could not be verified. */
  allRequiredVerified?: boolean;
}

export interface ProvisioningApplyResult {
  success: boolean;
  deviceId: string;
  deviceName: string;
  backupFilename?: string;
  executedStages: ExecutedStageLog[];
  failedStage?: string;
  failureReason?: string;
  recoveryInstructions?: string;
  verification: ProvisioningVerificationResult;
}

