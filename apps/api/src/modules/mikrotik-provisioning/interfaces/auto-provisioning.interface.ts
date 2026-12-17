import type {
  RouterBackupItem,
  RouterBridgeItem,
  RouterBridgePortItem,
  RouterDhcpClientItem,
  RouterDhcpNetworkItem,
  RouterDhcpServerItem,
  RouterDnsConfigItem,
  RouterHotspotServerItem,
  RouterHotspotServerProfileItem,
  RouterInterfaceItem,
  RouterIpAddressItem,
  RouterIpPoolItem,
  RouterNatRuleItem,
  RouterNtpServerItem,
  RouterPackageItem,
  RouterPppoeClientItem,
  RouterBondingItem,
  RouterQueueTypeItem,
  RouterResource,
  RouterRouteItem,
  RouterSchedulerItem,
  RouterVlanItem,
  RouterWifiInterfaceItem,
  RouterWirelessInterfaceItem,
  RouterboardInfo,
  HotspotProfileItem,
  HotspotUserItem,
} from '../../../core/mikrotik/interfaces/mikrotik-client.interface';
import type { CollectionReadMap } from '../../../core/discovery/collection-read.util';

export interface DiscoveryCompletenessReport {
  isComplete: boolean;
  failedCoreQueries: string[];
  failedOptionalQueries: string[];
  warnings: string[];
  /**
   * Authoritative per-collection read state ('OK' | 'FAILED' | 'NOT_READ').
   * Only collections proven 'OK' may authorize creation of unique resources;
   * a missing entry is treated as NOT_READ (never as proven absence).
   */
  collectionReads?: CollectionReadMap;
}

/** A resource that could not be safely resolved while planning. */
export interface ResourceResolutionIssue {
  /** DISCOVERY_UNKNOWN: collection could not be read. CONFLICT: existing resource differs. */
  kind: 'DISCOVERY_UNKNOWN' | 'CONFLICT';
  /** Discovery collection key (e.g. 'pools', 'dhcpServers'). */
  collection: string;
  /** Human readable resource type (e.g. 'IP Pool'). */
  resourceType: string;
  /** Resource identifier involved (e.g. pool name). */
  identifier: string;
  /** Detailed Arabic reason surfaced to the operator. */
  message: string;
}

export type RouterOsMajorFamily = 'ROS6' | 'ROS7' | 'UNKNOWN';
export type WirelessStackType = 'LEGACY_WIRELESS' | 'WIFIWAVE2' | 'WIFI_QCOM' | 'NONE';
export type NtpStackType = 'SNTP_V6' | 'NTP_PKG_V6' | 'NTP_V7' | 'NONE';

export type ProvisioningStageId =
  | 'WAN'
  | 'LAN_BRIDGE'
  | 'IP_ADDRESSING'
  | 'DHCP'
  | 'DNS'
  | 'FIREWALL'
  | 'NAT'
  | 'WIRELESS_WIFI'
  | 'HOTSPOT'
  | 'USER_PROFILES'
  | 'QUEUES'
  | 'SCHEDULER_MONITORING';

export interface DiscoveredDeviceMetadata {
  deviceId: string;
  deviceName: string;
  host: string;
  boardName: string;
  model: string;
  version: string;
  majorVersion: number;
  minorVersion: number;
  osFamily: RouterOsMajorFamily;
  architecture: string;
  platform: string;
  identity: string;
  uptime: string;
  cpuLoad: number;
  freeMemoryBytes: number;
  totalMemoryBytes: number;
  freeHddBytes: number;
  totalHddBytes: number;
  serialNumber?: string;
  currentFirmware?: string;
  factorySoftware?: string;
}

export type InferredInterfaceRole = 'WAN' | 'LAN' | 'MANAGEMENT' | 'UNUSED' | 'AMBIGUOUS';

export interface InterfaceRoleAssessment {
  name: string;
  type: string;
  enabled: boolean;
  running: boolean;
  hasIp: boolean;
  ipAddresses: string[];
  bridged: boolean;
  bridgeName?: string;
  role: InferredInterfaceRole;
  confidence: 'CONFIRMED' | 'INFERRED' | 'AMBIGUOUS';
  isWanCandidate: boolean;
  isLanCandidate: boolean;
  isManagementPath: boolean;
  hasExistingConfig: boolean;
  reasons: string[];
}

export interface RouterCapabilities {
  osFamily: RouterOsMajorFamily;
  version: string;
  majorVersion: number;
  minorVersion: number;
  boardName: string;
  model: string;
  architecture: string;
  supportsHotspot: boolean;
  wirelessStack: WirelessStackType;
  supportsWireless: boolean;
  supportsWifi: boolean;
  wirelessInterfaces: Array<{ name: string; defaultName?: string; ssid?: string; disabled: boolean }>;
  wifiInterfaces: Array<{ name: string; defaultName?: string; ssid?: string; disabled: boolean }>;
  ntpStack: NtpStackType;
  supportsNtpServersTable: boolean;
  supportsQueueTypes: boolean;
  supportsScheduler: boolean;
  supportsNetwatch: boolean;
  supportsRscExport: boolean;
  supportsBinaryBackup: boolean;
  supportsRestApi: boolean;
  supportsSafeModeInCurrentSession: boolean;
  safeModeReason: string;
  hasEnoughDiskForBackup: boolean;
  freeHddBytes: number;
  ethernetPorts: string[];
  sfpPorts: string[];
  totalPhysicalPorts: number;
  installedPackages: Array<{ name: string; version?: string; disabled: boolean }>;
  isCompatible: boolean;
  compatibilityStatus: 'COMPATIBLE' | 'COMPATIBLE_WITH_LIMITATIONS' | 'INCOMPATIBLE';
  compatibilitySummary: string;
  warnings: string[];
}

export interface FullRouterDiscoveryReport {
  device: DiscoveredDeviceMetadata;
  capabilities: RouterCapabilities;
  interfacesAssessment: InterfaceRoleAssessment[];
  resource: RouterResource;
  routerboard: RouterboardInfo;
  packages: RouterPackageItem[];
  interfaces: RouterInterfaceItem[];
  bridges: RouterBridgeItem[];
  bridgePorts: RouterBridgePortItem[];
  vlans: RouterVlanItem[];
  wirelessInterfaces: RouterWirelessInterfaceItem[];
  wifiInterfaces: RouterWifiInterfaceItem[];
  ipAddresses: RouterIpAddressItem[];
  pools: RouterIpPoolItem[];
  dhcpClients: RouterDhcpClientItem[];
  dhcpServers: RouterDhcpServerItem[];
  dhcpNetworks: RouterDhcpNetworkItem[];
  dnsConfig: RouterDnsConfigItem;
  natRules: RouterNatRuleItem[];
  mangleRules: Array<{ id?: string; chain?: string; action?: string; outInterface?: string; comment?: string; disabled?: boolean }>;
  filterRules: Array<{ id?: string; chain?: string; action?: string; inInterface?: string; protocol?: string; dstPort?: string; comment?: string; disabled?: boolean }>;
  routes: RouterRouteItem[];
  bondingInterfaces?: RouterBondingItem[];
  pppoeClients?: RouterPppoeClientItem[];
  hotspotServers: RouterHotspotServerItem[];
  hotspotServerProfiles: RouterHotspotServerProfileItem[];
  hotspotUserProfiles: HotspotProfileItem[];
  /**
   * Rows of `/ip/hotspot/user` (the GLOBAL Hotspot users, not the sessions).
   *
   * Used to prove that a Hotspot USER PROFILE is not referenced by any
   * surviving user before CLEAN_SETUP removes it: zero ACTIVE SESSIONS only
   * proves nobody is online right now, it says nothing about static users
   * (cards) that keep `profile=<name>` while offline.
   *
   *  - `undefined` -> the users table was never read / not carried by this
   *    report: no user profile may be declared unreferenced (fail-closed).
   *  - `array`     -> authoritative known state (possibly `[]` = proven that
   *    no user exists); the read state travels in
   *    `discoveryCompleteness.collectionReads['hotspotUsers']`.
   */
  hotspotUsers?: HotspotUserItem[];
  queueTypes: RouterQueueTypeItem[];
  schedulers: RouterSchedulerItem[];
  /**
   * Rows of the ROS7 `/system/ntp/client/servers` table.
   * - `undefined` + `ntpServersReadFailed !== true`  -> NTP table not applicable (e.g. ROS6).
   * - `undefined` + `ntpServersReadFailed === true`  -> UNKNOWN state (read attempted and failed):
   *   planners must never treat this as "no servers exist".
   * - `array` -> authoritative known state read from the router.
   */
  ntpServers?: RouterNtpServerItem[];
  ntpServersReadFailed?: boolean;
  /**
   * Count of ACTIVE Hotspot sessions observed at discovery time.
   * Invariant: the count is present only when the read actually succeeded —
   * the authoritative OK/FAILED/NOT_READ state travels in
   * `discoveryCompleteness.collectionReads['activeHotspotSessions']`.
   *
   *  - `undefined` -> the sessions table was never read / could not be read:
   *    nothing may be deleted on the assumption "nobody is connected".
   *  - `number`    -> proven count; ONLY `0` may authorise the CLEAN_SETUP
   *    foreign Hotspot-server cleanup (base-routeros.adapter).
   */
  activeHotspotSessionsCount?: number;
  existingBackups: RouterBackupItem[];
  discoveryCompleteness?: DiscoveryCompletenessReport;
  wanRoleAmbiguous: boolean;
  suggestedWanInterface?: string;
  suggestedLanInterfaces: string[];
  managementInterface?: string;
  discoveredAt: string;
  snapshotHash: string;
}

export interface PlannedCommandSpec {
  order: number;
  stage: ProvisioningStageId;
  description: string;
  commandMasked: string;
  executionWords: string[];
  cliPreview: string;
  idempotent: boolean;
  safeToRetry: boolean;
  checkExistingStrategy?: string;
  rollbackWords?: string[];
  createdResourceType?: string;
}

export interface PlannedStageDiffSummary {
  currentItems: string[];
  addedItems: string[];
  changedItems: string[];
  skippedItems: string[];
}

export interface PlannedProvisioningStage {
  stepOrder: number;
  stage: ProvisioningStageId;
  title: string;
  description: string;
  status: 'PLANNED' | 'SKIPPED_UNSUPPORTED' | 'SKIPPED_EXISTING';
  skipReason?: string;
  dependsOn: ProvisioningStageId[];
  preconditions: string[];
  requiredCapabilities: string[];
  expectedResult: string;
  validationRule: string;
  rollbackAction: string;
  riskLevel: 'LOW' | 'MEDIUM' | 'HIGH';
  diffSummary: PlannedStageDiffSummary;
  commands: PlannedCommandSpec[];
}

export interface ManagementSafetyReport {
  isDetermined: boolean;
  isSevered: boolean;
  mgmtIp: string;
  mgmtInterface?: string;
  mgmtPhysicalPorts: string[];
  conflictType?: string;
  blockedReasons: string[];
  warnings: string[];
}

export interface AutoProvisioningPlan {
  planId: string;
  planHash: string;
  deviceId: string;
  deviceName: string;
  template: string;
  rosVersion: string;
  osFamily: RouterOsMajorFamily;
  boardName: string;
  model: string;
  capabilities: RouterCapabilities;
  managementSafety: ManagementSafetyReport;
  wanConfirmationRequired: boolean;
  wanConfirmationReasons: string[];
  diffOverview: {
    currentSettings: string[];
    newSettings: string[];
    addedItems: string[];
    changedItems: string[];
    skippedItems: string[];
    riskNotes: string[];
  };
  stages: PlannedProvisioningStage[];
  totalPlannedCommands: number;
  canProceed: boolean;
  blockedReasons: string[];
  /** Fail-closed resource resolution issues (unknown reads / explicit conflicts). */
  resolutionIssues?: ResourceResolutionIssue[];
  warnings: Array<{ code: string; severity: 'INFO' | 'WARNING' | 'CRITICAL'; message: string; suggestedAction?: string }>;
  requiresBackup: boolean;
  createdAt: string;
  planToken?: {
    tenantId: string;
    deviceId: string;
    /** Router address the plan was signed for (covered by the signature). */
    host?: string;
    sessionId: string;
    nonce: string;
    planHash: string;
    snapshotHash: string;
    issuedAt: string;
    expiresAt: string;
    canonicalPayload: string;
    signature: string;
    publicKey: string;
  };
}
