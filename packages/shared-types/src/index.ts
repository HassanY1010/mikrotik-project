// =============================================================================
// Shared Types — MikroTik SaaS Platform
// =============================================================================
// This package contains TypeScript types, interfaces, and enums that are
// shared between the backend API, admin web app, and (via code generation)
// the mobile app.
// =============================================================================

// ---------- Enumerations ----------
import type { HotspotPublishVerification, PublishOutcome } from './hotspot-target-resolution';
import type { HotspotApprovalBinding, HotspotPublishContext } from './hotspot-reconciliation';

/** Tenant account status */
export enum TenantStatus {
  ACTIVE = 'ACTIVE',
  SUSPENDED = 'SUSPENDED',
  CANCELLED = 'CANCELLED',
  PENDING = 'PENDING',
}

/** User account status */
export enum UserStatus {
  ACTIVE = 'ACTIVE',
  INACTIVE = 'INACTIVE',
  SUSPENDED = 'SUSPENDED',
  PENDING_VERIFICATION = 'PENDING_VERIFICATION',
}

/** Platform-wide role names */
export enum RoleName {
  SUPER_ADMIN = 'SUPER_ADMIN',
  OWNER = 'OWNER',
  TENANT_ADMIN = 'TENANT_ADMIN',
  ADMIN = 'ADMIN',
  MANAGER = 'MANAGER',
  CASHIER = 'CASHIER',
  EMPLOYEE = 'EMPLOYEE',
}

/** Permission actions */
export enum PermissionAction {
  CREATE = 'create',
  READ = 'read',
  UPDATE = 'update',
  DELETE = 'delete',
  MANAGE = 'manage',
}

/** Permission resources */
export enum PermissionResource {
  TENANT = 'tenant',
  USER = 'user',
  ROLE = 'role',
  SUBSCRIPTION = 'subscription',
  PLAN = 'plan',
  MIKROTIK_DEVICE = 'mikrotik_device',
  HOTSPOT_PROFILE = 'hotspot_profile',
  HOTSPOT_USER = 'hotspot_user',
  CARD = 'card',
  CARD_GENERATION = 'card_generation',
  SALE = 'sale',
  TEMPLATE = 'template',
  PRINTER = 'printer',
  PRINT_JOB = 'print_job',
  REPORT = 'report',
  ANALYTICS = 'analytics',
  AUDIT_LOG = 'audit_log',
  SETTINGS = 'settings',
}

/** MikroTik device connection status */
export enum MikroTikDeviceStatus {
  CONNECTED = 'CONNECTED',
  DISCONNECTED = 'DISCONNECTED',
  TESTING = 'TESTING',
  AUTH_FAILED = 'AUTH_FAILED',
  PERMISSION_DENIED = 'PERMISSION_DENIED',
  ROUTER_UNREACHABLE = 'ROUTER_UNREACHABLE',
  CONNECTION_TIMEOUT = 'CONNECTION_TIMEOUT',
  CONFIG_REQUIRED = 'CONFIG_REQUIRED',
  UNSUPPORTED_METHOD = 'UNSUPPORTED_METHOD',
  ERROR = 'ERROR',
  UNKNOWN = 'UNKNOWN',
}

/** MikroTik connection protocol */
export enum MikroTikProtocol {
  API = 'API',
  API_SSL = 'API_SSL',
  REST = 'REST',
}

/** RouterOS major version */
export enum RouterOSVersion {
  V6 = 'V6',
  V7 = 'V7',
  UNKNOWN = 'UNKNOWN',
}

/** Card lifecycle states */
export enum CardStatus {
  GENERATED = 'GENERATED',
  AVAILABLE = 'AVAILABLE',
  SOLD = 'SOLD',
  ACTIVE = 'ACTIVE',
  EXPIRED = 'EXPIRED',
  DISABLED = 'DISABLED',
  FAILED = 'FAILED',
}

/** Legal card state transitions */
export const CARD_TRANSITIONS: Readonly<Record<CardStatus, CardStatus[]>> = {
  [CardStatus.GENERATED]: [CardStatus.AVAILABLE, CardStatus.FAILED],
  [CardStatus.AVAILABLE]: [CardStatus.SOLD, CardStatus.DISABLED],
  [CardStatus.SOLD]: [CardStatus.ACTIVE],
  [CardStatus.ACTIVE]: [CardStatus.EXPIRED, CardStatus.DISABLED],
  [CardStatus.EXPIRED]: [],
  [CardStatus.DISABLED]: [],
  [CardStatus.FAILED]: [CardStatus.AVAILABLE], // retry/recovery
};

/** Card generation job status */
export enum CardGenerationJobStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  PARTIAL = 'PARTIAL',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

/** Subscription status */
export enum SubscriptionStatus {
  ACTIVE = 'ACTIVE',
  EXPIRED = 'EXPIRED',
  SUSPENDED = 'SUSPENDED',
  CANCELLED = 'CANCELLED',
  TRIAL = 'TRIAL',
}

/** Subscription billing period */
export enum BillingPeriod {
  MONTHLY = 'MONTHLY',
  YEARLY = 'YEARLY',
}

/** Subscription plan names */
export enum PlanName {
  BASIC = 'BASIC',
  PRO = 'PRO',
  BUSINESS = 'BUSINESS',
}

/** Sale status */
export enum SaleStatus {
  COMPLETED = 'COMPLETED',
  REFUNDED = 'REFUNDED',
  CANCELLED = 'CANCELLED',
}

/** Print job status */
export enum PrintJobStatus {
  PENDING = 'PENDING',
  PROCESSING = 'PROCESSING',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  CANCELLED = 'CANCELLED',
}

/** Printer type */
export enum PrinterType {
  A4 = 'A4',
  THERMAL_58MM = 'THERMAL_58MM',
  THERMAL_80MM = 'THERMAL_80MM',
}

/** Printer connection type */
export enum PrinterConnectionType {
  USB = 'USB',
  BLUETOOTH = 'BLUETOOTH',
  WIFI = 'WIFI',
  NETWORK = 'NETWORK',
}

/** Offline sync operation states */
export enum SyncStatus {
  PENDING = 'PENDING',
  SYNCING = 'SYNCING',
  SYNCED = 'SYNCED',
  FAILED = 'FAILED',
  CONFLICT = 'CONFLICT',
}

/** Audit log action types */
export enum AuditAction {
  // Auth
  LOGIN = 'LOGIN',
  LOGOUT = 'LOGOUT',
  LOGIN_FAILED = 'LOGIN_FAILED',
  PASSWORD_CHANGED = 'PASSWORD_CHANGED',
  PASSWORD_RESET_REQUESTED = 'PASSWORD_RESET_REQUESTED',
  TOKEN_REFRESHED = 'TOKEN_REFRESHED',
  // Users
  USER_CREATED = 'USER_CREATED',
  USER_UPDATED = 'USER_UPDATED',
  USER_DELETED = 'USER_DELETED',
  USER_SUSPENDED = 'USER_SUSPENDED',
  USER_ACTIVATED = 'USER_ACTIVATED',
  // Roles & Permissions
  ROLE_ASSIGNED = 'ROLE_ASSIGNED',
  ROLE_REVOKED = 'ROLE_REVOKED',
  PERMISSION_CHANGED = 'PERMISSION_CHANGED',
  // Tenants
  TENANT_CREATED = 'TENANT_CREATED',
  TENANT_UPDATED = 'TENANT_UPDATED',
  TENANT_SUSPENDED = 'TENANT_SUSPENDED',
  // Subscriptions
  SUBSCRIPTION_ACTIVATED = 'SUBSCRIPTION_ACTIVATED',
  SUBSCRIPTION_CHANGED = 'SUBSCRIPTION_CHANGED',
  SUBSCRIPTION_SUSPENDED = 'SUBSCRIPTION_SUSPENDED',
  SUBSCRIPTION_CANCELLED = 'SUBSCRIPTION_CANCELLED',
  // MikroTik
  DEVICE_ADDED = 'DEVICE_ADDED',
  DEVICE_UPDATED = 'DEVICE_UPDATED',
  DEVICE_DELETED = 'DEVICE_DELETED',
  DEVICE_CONNECTION_TESTED = 'DEVICE_CONNECTION_TESTED',
  // Cards
  CARDS_GENERATED = 'CARDS_GENERATED',
  CARD_STATE_CHANGED = 'CARD_STATE_CHANGED',
  CARD_DISABLED = 'CARD_DISABLED',
  // Sales
  SALE_CREATED = 'SALE_CREATED',
  SALE_REFUNDED = 'SALE_REFUNDED',
  // Printing
  PRINT_JOB_CREATED = 'PRINT_JOB_CREATED',
  PRINT_JOB_REPRINTED = 'PRINT_JOB_REPRINTED',
  // Templates
  TEMPLATE_CREATED = 'TEMPLATE_CREATED',
  TEMPLATE_UPDATED = 'TEMPLATE_UPDATED',
  TEMPLATE_DELETED = 'TEMPLATE_DELETED',
  // Settings
  SETTINGS_UPDATED = 'SETTINGS_UPDATED',
}

// ---------- Common API Response types ----------

/** Standard paginated response wrapper */
export interface PaginatedResponse<T> {
  data: T[];
  meta: PaginationMeta;
}

/** Pagination metadata */
export interface PaginationMeta {
  total: number;
  page: number;
  limit: number;
  totalPages: number;
  hasNextPage: boolean;
  hasPreviousPage: boolean;
}

/** Standard API success response */
export interface ApiResponse<T = unknown> {
  success: true;
  data: T;
  requestId?: string;
  timestamp: string;
}

/** Standard API error response */
export interface ApiErrorResponse {
  success: false;
  error: {
    code: string;
    message: string;
    details?: unknown;
  };
  requestId?: string;
  timestamp: string;
}

/** Pagination query parameters */
export interface PaginationQuery {
  page?: number;
  limit?: number;
  sortBy?: string;
  sortOrder?: 'asc' | 'desc';
}

// ---------- Health Check types ----------

export interface HealthStatus {
  status: 'ok' | 'degraded' | 'error';
  timestamp: string;
  version: string;
  uptime: number;
  checks: Record<string, HealthCheckResult>;
}

export interface HealthCheckResult {
  status: 'ok' | 'error';
  message?: string;
  details?: Record<string, unknown>;
  responseTimeMs?: number;
}

// ---------- Auth types ----------

export interface JwtPayload {
  sub: string;
  tenantId: string | null;
  email: string;
  roles: string[];
  permissions: string[];
  sessionId: string;
  iat?: number;
  exp?: number;
}

export interface TokenPair {
  accessToken: string;
  refreshToken: string;
  expiresIn: number;
}

// ---------- Dashboard / Analytics types ----------

export interface DashboardMetrics {
  tenantId: string;
  cards: {
    total: number;
    available: number;
    sold: number;
    active: number;
    expired: number;
    disabled: number;
  };
  sales: {
    total: number;
    todayTotal: number;
    thisMonthTotal: number;
    revenue: number;
    todayRevenue: number;
    thisMonthRevenue: number;
  };
  devices: {
    total: number;
    connected: number;
    disconnected: number;
    error: number;
  };
  jobs: {
    pendingGenerations: number;
    failedJobs: number;
  };
  updatedAt: string;
}

// ---------- Agent Remote Connectivity types ----------

export enum AgentStatus {
  ONLINE = 'ONLINE',
  OFFLINE = 'OFFLINE',
  REVOKED = 'REVOKED',
}

export enum AgentCommandStatus {
  PENDING = 'PENDING',
  DISPATCHED = 'DISPATCHED',
  COMPLETED = 'COMPLETED',
  FAILED = 'FAILED',
  EXPIRED = 'EXPIRED',
}

export enum AgentCommandType {
  ROUTER_HEALTH = 'system.router.health',
  HOTSPOT_BATCH_ADD = 'hotspot.user.batch_add',
  HOTSPOT_USER_REMOVE = 'hotspot.user.remove',
  HOTSPOT_VERIFY_BATCH = 'hotspot.user.verify_batch',
  HOTSPOT_SESSION_LIST = 'hotspot.session.list',
  // PPPoE & Broadband Command Types
  PPPOE_PROFILE_SYNC = 'pppoe.profile.sync',
  PPPOE_SECRET_ADD = 'pppoe.secret.add',
  PPPOE_SECRET_UPDATE = 'pppoe.secret.update',
  PPPOE_SECRET_DISABLE = 'pppoe.secret.disable',
  PPPOE_SECRET_ENABLE = 'pppoe.secret.enable',
  PPPOE_SECRET_REMOVE = 'pppoe.secret.remove',
  PPPOE_SESSION_LIST = 'pppoe.session.list',
  PPPOE_SESSION_DISCONNECT = 'pppoe.session.disconnect',
  // Hotspot Captive Portal Designer & Publisher
  HOTSPOT_PORTAL_PUBLISH = 'hotspot.portal.publish',
}

// ---------- PPPoE / Broadband Domain Types ----------

export enum PppoeAccountStatus {
  ACTIVE = 'ACTIVE',
  DISABLED = 'DISABLED',
  EXPIRED = 'EXPIRED',
  SUSPENDED = 'SUSPENDED',
}

export interface PppoeProfileItem {
  id: string;
  tenantId: string;
  deviceId: string;
  name: string;
  rateLimit?: string | null;
  localAddress?: string | null;
  remoteAddress?: string | null;
  dnsServers?: string | null;
  onlyOne: boolean;
  price: number;
  description?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PppoeAccountItem {
  id: string;
  tenantId: string;
  deviceId: string;
  profileId: string;
  profileName?: string;
  username: string;
  status: PppoeAccountStatus;
  callerId?: string | null;
  staticIp?: string | null;
  customerName?: string | null;
  customerPhone?: string | null;
  price: number;
  billingCycle: string;
  expiresAt?: string | null;
  notes?: string | null;
  syncStatus: string;
  syncError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface PppoeActiveSessionItem {
  id: string;
  tenantId: string;
  deviceId: string;
  accountId?: string | null;
  username: string;
  ipAddress: string;
  macAddress?: string | null;
  uptimeSeconds: number;
  bytesIn: number;
  bytesOut: number;
  sessionId?: string | null;
  startedAt: string;
}

// ---------- PPPoE Agent Command Payloads ----------

export interface PppoeProfileSyncPayload {
  name: string;
  rateLimit?: string;
  localAddress?: string;
  remoteAddress?: string;
  dnsServers?: string;
  onlyOne?: boolean;
}

export interface PppoeSecretAddPayload {
  username: string;
  password?: string;
  profile: string;
  callerId?: string;
  remoteAddress?: string;
  comment?: string;
  disabled?: boolean;
}

export interface PppoeSecretUpdatePayload {
  username: string;
  password?: string;
  profile?: string;
  callerId?: string;
  remoteAddress?: string;
  comment?: string;
  disabled?: boolean;
}

export interface PppoeSecretStatusPayload {
  username: string;
  disconnectActive?: boolean;
}

export interface PppoeSecretRemovePayload {
  username: string;
  disconnectActive?: boolean;
}

export interface PppoeSessionDisconnectPayload {
  username?: string;
  sessionId?: string;
}

export interface PppoeBatchResult {
  total: number;
  createdCount: number;
  alreadyExistingCount: number;
  failedCount: number;
  errors?: Array<{ username: string; error: string }>;
}

// ---------- HotSpot Captive Portal Domain Types ----------

export enum HotspotPortalThemePreset {
  MODERN_DARK = 'MODERN_DARK',
  STARLINK_CYAN = 'STARLINK_CYAN',
  SUNSET_ORANGE = 'SUNSET_ORANGE',
  MINIMAL_LIGHT = 'MINIMAL_LIGHT',
}

export enum HotspotPortalLoginMethod {
  VOUCHER = 'VOUCHER',
  USER_PASS = 'USER_PASS',
  BOTH = 'BOTH',
}

/**
 * Central, adjustable size budget (UTF-8 bytes) for text portal files
 * (HTML/JS/CSS) uploaded to RouterOS through `/file/set =contents=...`.
 *
 * RouterOS v6 is documented (see MIKROTIK_INTEGRATION_AUDIT.md) to cap string
 * file contents around 4096 bytes, but this ceiling has NOT yet been verified
 * on real v6/v7 hardware. It is therefore enforced as a protective guard:
 * any text file above the budget is rejected BEFORE upload (never truncated),
 * and post-upload size verification remains the authoritative check.
 *
 * Binary files (base64) are exempt from this pre-upload budget and rely on
 * post-upload byte-size verification instead.
 */
export const PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES = 4096;

export interface HotspotPortalConfig {
  id: string;
  tenantId: string;
  name: string;
  themePreset: HotspotPortalThemePreset;
  networkName: string;
  title: string;
  subtitle: string;
  logoUrl?: string | null;
  primaryColor: string;
  accentColor: string;
  backgroundColor: string;
  cardColor: string;
  textColor: string;
  loginMethod: HotspotPortalLoginMethod;
  showRemainingTime: boolean;
  contactPhone?: string | null;
  termsText?: string | null;
  footerText?: string | null;
  customCss?: string | null;
  isDefault: boolean;
  publishedDeviceId?: string | null;
  lastPublishedAt?: string | null;
  syncStatus: string;
  syncError?: string | null;
  createdAt: string;
  updatedAt: string;
}

export interface HotspotPortalFile {
  name: string;
  content: string;
  encoding?: 'utf-8' | 'base64';
}

export interface HotspotPortalPublishPayload {
  templateId?: string;
  directoryName: string; // e.g. "hotspot" or "hotspot-sudafi"
  files: HotspotPortalFile[];
  /**
   * Explicit target profile. When it is absent/empty the unified resolver
   * discovers the profile bound to the enabled Hotspot Server — never an
   * arbitrary "first profile". A supplied name that does not exist on the
   * router is a hard failure (REQUESTED_PROFILE_NOT_FOUND).
   */
  applyToProfile?: string;
  /**
   * Interface serving the client network (e.g. "bridge-local"). Optional: when
   * provided it disambiguates multiple enabled Hotspot Servers and is required
   * by the resolver if they sit on different interfaces.
   */
  clientInterface?: string;
  /**
   * Explicit Hotspot server name (disambiguation dialog "pick another").
   * Narrowing only — never widens the candidate set.
   */
  applyToServer?: string;
  /**
   * Explicit human approval to switch html-directory on a Server Profile the
   * provenance layer could NOT prove we own. Without it the agent stops with
   * `hotspot-reconciliation:TARGET_SELECTION_REQUIRED` before writing anything.
   * The approval only counts together with `approvalBinding` below.
   */
  htmlDirectoryConfirmed?: boolean;
  /**
   * Context binding of that approval (echoed from the plan's
   * `approvalBinding`): router identity, tenant, device, server, profile and
   * both html-directory values. Any drift between this and the live state at
   * write time cancels the approval — the publish stops again instead of
   * reusing a stale consent.
   */
  htmlDirectoryApproval?: HotspotApprovalBinding | null;
  /**
   * Server-supplied identity of the publish session (set by the API when it
   * queues this command). The worker validates `htmlDirectoryApproval`
   * against this context — never against values the client chose.
   */
  publishContext?: HotspotPublishContext | null;
  overwriteConfirmed?: boolean;
}

export interface HotspotPortalPublishResult {
  published: boolean;
  directory: string;
  stagingDirectory?: string;
  filesWritten: string[];
  filesVerified?: string[];
  profileUpdated?: string;
  /**
   * Read-back verification result: true only after re-reading the profile from
   * the router and confirming `html-directory` equals the staging directory.
   */
  profileSwitchVerified?: boolean;
  /** The html-directory value actually read back from the router after the switch. */
  profileUpdatedHtmlDirectory?: string;
  /**
   * How the target profile was resolved (unified resolver contract in
   * `hotspot-target-resolution.ts`):
   * - 'requested': applyToProfile was supplied AND bound to an enabled server.
   * - 'bound-server': discovered from the enabled Hotspot server binding.
   * The former 'canonical' fallback (arbitrary first profile) was removed:
   * a profile that no enabled server uses is never a valid publish target.
   */
  profileResolution?: 'requested' | 'bound-server';
  /** Interface of the resolved Hotspot server (null when ambiguous/unknown). */
  serverInterface?: string | null;
  /** True when several enabled servers share the resolved profile. */
  serverAmbiguous?: boolean;
  /** Non-empty when resolution used a fallback/note worth surfacing to the operator. */
  resolutionNotes?: string[];
  /**
   * Staged, honestly-labelled verification of the publish. Stages that could
   * not be exercised (no reachable router, no field test) are `NOT_TESTED` —
   * never reported as a pass. See `isPortalFullyOperational`.
   */
  verification?: HotspotPublishVerification;
  /**
   * Honest outcome derived from `verification` (never from the upload alone):
   * FULLY_VERIFIED | PARTIALLY_VERIFIED | PENDING | FAILED. Produced by
   * `derivePublishOutcome` so the API, Agent and every UI agree.
   */
  publishOutcome?: PublishOutcome;
  /** Arabic label for `publishOutcome`. */
  publishOutcomeLabel?: string;
  /** Expected UTF-8 byte size of login.html before upload (when present in the bundle). */
  loginHtmlExpectedBytes?: number;
  /** Verified byte size of login.html read back from the router after upload. */
  loginHtmlVerifiedBytes?: number;
  originalProfileName?: string;
  originalHtmlDirectory?: string;
  /**
   * Original `html-directory-override` of the target profile (empty string when
   * the profile has no override). The publish flow never modifies it.
   */
  originalHtmlDirectoryOverride?: string;
  rollbackSupported?: boolean;
  /**
   * True only when restoring `originalHtmlDirectory` was actually attempted
   * after a failed switch or a failed read-back verification.
   */
  rollbackAttempted?: boolean;
  /**
   * True only when a rollback was attempted AND a follow-up read-back proved
   * the router is back on `originalHtmlDirectory`. Never claimed without a read.
   */
  rollbackVerified?: boolean;
  message?: string;
}

export interface HotspotProfileRollbackDto {
  profileName: string;
  htmlDirectory: string;
}

export interface HotspotInspectionResult {
  deviceId: string;
  deviceName: string;
  activeDirectory: string;
  hasFlashStorage: boolean;
  profiles: Array<{ name: string; htmlDirectory?: string }>;
  existingFilesCount: number;
  existingFiles: string[];
}

// ---------- Unified Hotspot target resolution + staged publish verification ----------
// Single source of truth shared by the API, the LAN Agent and (mirrored) Flutter.
export * from './hotspot-target-resolution';
export * from './hotspot-network-preconditions';
export * from './hotspot-captive-verification';

// ---------- Smart Legacy Reconciliation: provenance + safe target plan ----------
// Same single-source-of-truth contract, mirrored line-for-line in Dart.
export * from './hotspot-ownership';
export * from './hotspot-reconciliation';

// ---------- Canonical profile contract (identity, field states, reads) -----
// Single source of truth for /ip/hotspot/user/profile, /ip/hotspot/profile
// and /ppp/profile across API, adapters, agent, admin and (mirrored) Flutter.
export * from './profile-contract';

// ---------- RouterOS resource parameter compatibility contract ----------
// Per-resource, per-operation parameter support with explicit evidence
// levels. Every planner lints its commands through this before transport.
export * from './routeros-resource-contract';


