class ApiEndpoints {
  // Default base URL (Cloud Render API)
  static const String defaultBaseUrl = 'https://mikrotik-api-yn0e.onrender.com/api/v1';

  // Auth endpoints
  static const String login = '/auth/login';
  static const String register = '/auth/register';
  static const String refresh = '/auth/refresh';
  static const String profile = '/auth/profile';
  static const String authMe = '/auth/me';
  static const String changePassword = '/auth/change-password';
  static const String forgotPassword = '/auth/forgot-password';
  static const String verifyResetCode = '/auth/verify-reset-code';
  static const String resetPassword = '/auth/reset-password';
  static const String deleteAccount = '/auth/account';

  // User management endpoints
  static const String users = '/users';
  static String userItem(String id) => '/users/$id';
  static String userDevices(String id) => '/users/$id/devices';
  static String userPermissions(String id) => '/users/$id/permissions';
  static const String userInvitations = '/users/invitations';
  static String userInvitationResend(String id) => '/users/invitations/$id/resend';
  static String userInvitationItem(String id) => '/users/invitations/$id';

  // Sync endpoints
  static const String syncPush = '/sync/push';
  static const String syncPull = '/sync/pull';
  static const String syncReserveCards = '/sync/reserve-cards';

  // Sales endpoints
  static const String salesCheckout = '/sales/checkout';
  static const String shiftSummary = '/sales/shift-summary';
  static const String closeShift = '/sales/close-shift';
  static const String dailyReport = '/sales/daily-report';

  // Hotspot profiles endpoint
  static const String hotspotProfiles = '/hotspot/profiles';
  static String hotspotProfileItem(String id) => '/hotspot/profiles/$id';
  static const String hotspotSessions = '/hotspot/sessions';

  // Devices endpoint
  static const String devices = '/devices';
  static const String deviceTestConnection = '/devices/test-connection';
  static String deviceTestConnectionById(String id) => '/devices/$id/test-connection';
  static String deviceAgentPairingCode(String id) => '/devices/$id/agent/pairing-code';
  static String deviceItem(String id) => '/devices/$id';
  static String deviceEmergencyLock(String id) => '/devices/$id/emergency-lock';
  static String deviceAntiTethering(String id) => '/devices/$id/anti-tethering';
  static String deviceTest(String id) => '/devices/$id/test-connection';
  static String deviceLocalTelemetry(String id) => '/devices/$id/local-telemetry';
  static String deviceResources(String id) => '/devices/$id/resources';
  static String deviceDiagnostics(String id) => '/devices/$id/diagnostics';
  static String deviceBackup(String id) => '/devices/$id/backup';
  static String deviceBackups(String id) => '/devices/$id/backups';
  static String deviceBackupRecordLocal(String id) => '/devices/$id/backups/record-local';
  static String deviceBackupDownload(String id, String filename) =>
      '/devices/$id/backups/$filename/download';
  static String deviceBackupRestore(String id) => '/devices/$id/backups/restore';
  static String deviceProvisionDiscover(String id) => '/devices/$id/provision/discover';
  static String deviceProvisionPreview(String id) => '/devices/$id/provision/preview';
  static String deviceProvisionApply(String id) => '/devices/$id/provision/apply';
  static String deviceConnectedDevices(String id) => '/devices/$id/connected-devices';
  static String deviceRouterUsers(String id) => '/devices/$id/router-users';

  // Hotspot
  static String hotspotKick(String sessionId) => '/hotspot/sessions/$sessionId/kick';

  // Cards & Batch Studio
  static const String cards = '/cards';
  static String cardItem(String id) => '/cards/$id';
  static const String cardsMatchingIds = '/cards/matching-ids';
  static const String cardsBulkDelete = '/cards/bulk-delete';
  static const String cardsBulkActivate = '/cards/bulk-activate';
  static const String cardsBulkDisable = '/cards/bulk-disable';
  static String cardStatus(String id) => '/cards/$id/status';
  static const String cardBatches = '/cards/batches';
  static String cardBatchMarkLocalSynced(String id) => '/cards/batches/$id/mark-local-synced';
  static const String cardTemplates = '/card-templates';
  static String cardTemplateItem(String id) => '/card-templates/$id';

  // Analytics & Reports
  static const String analyticsDashboard = '/analytics/dashboard';
  static const String financialReport = '/analytics/financial-report';
  static const String salesTransactions = '/sales/transactions';
  static const String expenses = '/expenses';
  static const String expensesSummary = '/expenses/summary';
  static String expenseItem(String id) => '/expenses/$id';
  static const String reportsSalesCsv = '/reports/sales/csv';
  static const String reportsCardsCsv = '/reports/cards/csv';
  static const String reportsExpensesCsv = '/reports/expenses/csv';

  // Cloud Wallet
  static const String currentTenant = '/tenants/current';
  static const String cardsQuota = '/cards/quota';
  static const String wallet = '/tenants/current/wallet';
  static const String walletRecharge = '/tenants/current/wallet/recharge';
  static const String walletTransactions = '/tenants/current/wallet/transactions';
  static const String walletSettings = '/tenants/current/wallet/settings';
  static const String walletRedeemPoints = '/tenants/current/wallet/redeem-points';

  // PPPoE & Broadband endpoints
  static String pppoeProfiles(String deviceId) => '/pppoe/devices/$deviceId/profiles';
  static String pppoeProfileItem(String deviceId, String id) => '/pppoe/devices/$deviceId/profiles/$id';
  static String pppoeProfileSync(String deviceId, String id) => '/pppoe/devices/$deviceId/profiles/$id/sync';

  static String pppoeAccounts(String deviceId) => '/pppoe/devices/$deviceId/accounts';
  static String pppoeAccountItem(String deviceId, String id) => '/pppoe/devices/$deviceId/accounts/$id';
  static String pppoeAccountDisable(String deviceId, String id) => '/pppoe/devices/$deviceId/accounts/$id/disable';
  static String pppoeAccountEnable(String deviceId, String id) => '/pppoe/devices/$deviceId/accounts/$id/enable';

  static String pppoeSessions(String deviceId, {bool sync = false}) =>
      '/pppoe/devices/$deviceId/sessions${sync ? '?sync=true' : ''}';
  static String pppoeSessionDisconnect(String deviceId) => '/pppoe/devices/$deviceId/sessions/disconnect';

  static String pppoeCommandStatus(String deviceId, String commandId) =>
      '/pppoe/devices/$deviceId/commands/$commandId';

  // Hotspot Portal Designer & Publisher
  static const String portalPresets = '/portal/presets';
  static const String portalTemplates = '/portal/templates';
  static String portalTemplateItem(String id) => '/portal/templates/$id';
  static String portalPreview(String id) => '/portal/templates/$id/preview';
  static const String portalPreviewDraft = '/portal/preview-draft';
  static String portalPublish(String deviceId) => '/portal/devices/$deviceId/publish';
  static String portalInspectHotspot(String deviceId) => '/portal/devices/$deviceId/inspect-hotspot';
  static String portalRollbackProfile(String deviceId) => '/portal/devices/$deviceId/rollback-profile';
  static String agentCommandStatus(String commandId) => '/agent/commands/$commandId';

  // Card PDF Archives
  static const String cardPdfArchives = '/card-pdf-archives';
  static const String cardPdfArchivesUpload = '/card-pdf-archives/upload';
  static String cardPdfArchiveItem(String id) => '/card-pdf-archives/$id';
  static String cardPdfArchiveDownload(String id) => '/card-pdf-archives/$id/download';

  // MikroTik Auto Provisioning Engine
  static String autoProvisionDiscover(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/discover';
  static String autoProvisionCapabilities(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/capabilities';
  static String autoProvisionPlan(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/plan';
  static String autoProvisionPreview(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/preview';
  static String autoProvisionBackup(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/backup';
  static String autoProvisionBackups(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/backups';
  static String autoProvisionBackupDownload(String backupId) =>
      '/mikrotik-provisioning/backups/$backupId/download';
  static String autoProvisionRestore(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/restore';
  static String autoProvisionApply(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/apply';
  static String autoProvisionOperations(String deviceId) =>
      '/mikrotik-provisioning/devices/$deviceId/operations';
  static String autoProvisionOperation(String operationId) =>
      '/mikrotik-provisioning/operations/$operationId';
  static String autoProvisionOperationCancel(String operationId) =>
      '/mikrotik-provisioning/operations/$operationId/cancel';
  static String autoProvisionOperationCommands(String operationId) =>
      '/mikrotik-provisioning/operations/$operationId/commands';
  static String autoProvisionOperationLogs(String operationId) =>
      '/mikrotik-provisioning/operations/$operationId/logs';
}

