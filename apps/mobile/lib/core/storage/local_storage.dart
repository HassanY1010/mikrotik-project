import 'dart:convert';
import 'package:shared_preferences/shared_preferences.dart';
import '../models/models.dart';
import '../constants/api_endpoints.dart';
import '../services/card_template_import_service.dart';

class LocalStorage {
  static const String _tokenKey = 'auth_token';
  static const String _refreshTokenKey = 'auth_refresh_token';
  static const String _userKey = 'auth_user';
  static const String _baseUrlKey = 'server_base_url';
  static const String _cardsKey = 'offline_cards';
  static const String _mutationsKey = 'offline_mutations';
  static const String _profilesKey = 'cached_profiles';
  static const String _routersKey = 'cached_routers';
  static const String _selectedRouterIdKey = 'selected_router_id';
  static const String _salesHistoryKey = 'local_sales_history';
  static const String _serverAvailableCardsKey = 'server_available_cards';
  static const String _themeModeKey = 'app_theme_mode';
  static const String _localeCodeKey = 'app_locale_code';
  static const String _customTemplatesKey = 'custom_card_templates';

  final SharedPreferences _prefs;

  LocalStorage(this._prefs);

  static Future<LocalStorage> init() async {
    final prefs = await SharedPreferences.getInstance();
    return LocalStorage(prefs);
  }

  // --- Server Available Cards Cache ---
  int getServerAvailableCards() {
    return _prefs.getInt(_serverAvailableCardsKey) ?? 0;
  }

  Future<void> setServerAvailableCards(int count) async {
    await _prefs.setInt(_serverAvailableCardsKey, count);
  }

  // --- Base URL ---
  String getBaseUrl() {
    final raw = _prefs.getString(_baseUrlKey);
    if (raw == null ||
        raw.trim().isEmpty ||
        raw.contains('localhost') ||
        raw.contains('10.0.2.2') ||
        raw.contains('127.0.0.1')) {
      return ApiEndpoints.defaultBaseUrl;
    }
    return raw.trim();
  }

  Future<void> setBaseUrl(String url) async {
    final trimmed = url.trim();
    if (trimmed.isEmpty ||
        trimmed.contains('localhost') ||
        trimmed.contains('10.0.2.2') ||
        trimmed.contains('127.0.0.1')) {
      await _prefs.setString(_baseUrlKey, ApiEndpoints.defaultBaseUrl);
    } else {
      await _prefs.setString(_baseUrlKey, trimmed);
    }
  }

  // --- Auth Token & Refresh Token ---
  String? getToken() {
    return _prefs.getString(_tokenKey);
  }

  Future<void> setToken(String token) async {
    await _prefs.setString(_tokenKey, token);
  }

  String? getRefreshToken() {
    return _prefs.getString(_refreshTokenKey);
  }

  Future<void> setRefreshToken(String token) async {
    await _prefs.setString(_refreshTokenKey, token);
  }

  Future<void> clearAuth() async {
    await _prefs.remove(_tokenKey);
    await _prefs.remove(_refreshTokenKey);
    await _prefs.remove(_userKey);
    await clearRoutersCache();
    await clearCachedProfiles();
    await clearTenantQuota();
  }

  // --- Auth User ---
  AuthUser? getUser() {
    final raw = _prefs.getString(_userKey);
    if (raw == null) return null;
    try {
      return AuthUser.fromJson(jsonDecode(raw) as Map<String, dynamic>);
    } catch (_) {
      return null;
    }
  }

  Future<void> setUser(AuthUser user) async {
    await _prefs.setString(_userKey, jsonEncode(user.toJson()));
  }

  // --- Offline Reserved Cards Pool ---
  List<OfflineCardModel> getOfflineCards() {
    final raw = _prefs.getStringList(_cardsKey) ?? [];
    return raw
        .map((str) => OfflineCardModel.fromJson(jsonDecode(str) as Map<String, dynamic>))
        .toList();
  }

  Future<void> saveOfflineCards(List<OfflineCardModel> cards) async {
    final raw = cards.map((c) => jsonEncode(c.toJson())).toList();
    await _prefs.setStringList(_cardsKey, raw);
  }

  Future<void> addOfflineCards(List<OfflineCardModel> newCards) async {
    final current = getOfflineCards();
    final Map<String, OfflineCardModel> map = {};
    for (final c in current) {
      map[c.id] = c;
      map[c.serialNumber] = c;
    }
    for (final c in newCards) {
      map[c.id] = c;
      map[c.serialNumber] = c;
    }
    // Deduplicate by unique id
    final unique = <String, OfflineCardModel>{};
    for (final card in map.values) {
      unique[card.id] = card;
    }
    await saveOfflineCards(unique.values.toList());
  }

  Future<void> removeOfflineCard(String cardId) async {
    final cards = getOfflineCards();
    cards.removeWhere((c) => c.id == cardId);
    await saveOfflineCards(cards);
  }

  Future<void> updateCardStatus(String cardId, String status) async {
    final cards = getOfflineCards();
    final index = cards.indexWhere((c) => c.id == cardId);
    if (index != -1) {
      cards[index].status = status;
      if (status == 'SOLD') {
        cards[index].soldAt = DateTime.now();
      }
      await saveOfflineCards(cards);
    }
  }

  // --- Offline Mutations Queue ---
  List<OfflineMutationModel> getMutations() {
    final raw = _prefs.getStringList(_mutationsKey) ?? [];
    return raw
        .map((str) => OfflineMutationModel.fromJson(jsonDecode(str) as Map<String, dynamic>))
        .toList();
  }

  Future<void> saveMutations(List<OfflineMutationModel> mutations) async {
    final raw = mutations.map((m) => jsonEncode(m.toJson())).toList();
    await _prefs.setStringList(_mutationsKey, raw);
  }

  Future<void> addMutation(OfflineMutationModel mutation) async {
    final current = getMutations();
    current.add(mutation);
    await saveMutations(current);
  }

  Future<void> removeAppliedMutations(List<String> clientMutationIds) async {
    final current = getMutations();
    current.removeWhere((m) => clientMutationIds.contains(m.clientMutationId));
    await saveMutations(current);
  }

  // --- Cached Profiles (Tenant + Router Isolated) ---
  String _getProfilesKey({String? tenantId, String? deviceId}) {
    final effectiveTenant = tenantId ?? getUser()?.tenantId ?? 'anon';
    final effectiveDevice = (deviceId != null && deviceId.isNotEmpty) ? deviceId : 'all';
    return '${_profilesKey}_${effectiveTenant}_$effectiveDevice';
  }

  List<HotspotProfileModel> getCachedProfiles({String? tenantId, String? deviceId}) {
    final key = _getProfilesKey(tenantId: tenantId, deviceId: deviceId);
    final raw = _prefs.getStringList(key) ?? [];
    return raw
        .map((str) => HotspotProfileModel.fromJson(jsonDecode(str) as Map<String, dynamic>))
        .toList();
  }

  Future<void> saveCachedProfiles(
    List<HotspotProfileModel> profiles, {
    String? tenantId,
    String? deviceId,
  }) async {
    final key = _getProfilesKey(tenantId: tenantId, deviceId: deviceId);
    final raw = profiles.map((p) => jsonEncode(p.toJson())).toList();
    await _prefs.setStringList(key, raw);
  }

  Future<void> clearCachedProfiles({String? tenantId, String? deviceId}) async {
    if (deviceId != null) {
      await _prefs.remove(_getProfilesKey(tenantId: tenantId, deviceId: deviceId));
      return;
    }
    final keysToRemove = _prefs
        .getKeys()
        .where((k) => k == _profilesKey || k.startsWith('${_profilesKey}_'))
        .toList();
    for (final k in keysToRemove) {
      await _prefs.remove(k);
    }
  }

  // --- Cached Routers & Active Selection (Tenant-Isolated) ---
  String _getRoutersKey([String? tenantId]) {
    final effective = tenantId ?? getUser()?.tenantId;
    return (effective != null && effective.isNotEmpty) ? '${_routersKey}_$effective' : _routersKey;
  }

  String _getSelectedRouterKey([String? tenantId]) {
    final effective = tenantId ?? getUser()?.tenantId;
    return (effective != null && effective.isNotEmpty) ? '${_selectedRouterIdKey}_$effective' : _selectedRouterIdKey;
  }

  List<RouterDeviceModel> getCachedRouters([String? expectedTenantId]) {
    final effectiveTenant = expectedTenantId ?? getUser()?.tenantId;
    final key = _getRoutersKey(effectiveTenant);
    // When tenant is known, strictly query that tenant's key without falling back to global/other tenant cache
    final raw = _prefs.getStringList(key) ?? (effectiveTenant == null ? _prefs.getStringList(_routersKey) : null) ?? [];
    return raw
        .map((str) {
          try {
            return RouterDeviceModel.fromJson(jsonDecode(str) as Map<String, dynamic>);
          } catch (_) {
            return null;
          }
        })
        .whereType<RouterDeviceModel>()
        .toList();
  }

  Future<void> saveCachedRouters(List<RouterDeviceModel> routers, [String? tenantId]) async {
    final effectiveTenant = tenantId ?? getUser()?.tenantId;
    final key = _getRoutersKey(effectiveTenant);
    final raw = routers.map((r) => jsonEncode(r.toJson())).toList();
    await _prefs.setStringList(key, raw);
    if (effectiveTenant == null) {
      await _prefs.setStringList(_routersKey, raw);
    }
  }

  String? getSelectedRouterId([String? expectedTenantId]) {
    final effectiveTenant = expectedTenantId ?? getUser()?.tenantId;
    final key = _getSelectedRouterKey(effectiveTenant);
    return _prefs.getString(key) ?? (effectiveTenant == null ? _prefs.getString(_selectedRouterIdKey) : null);
  }

  Future<void> setSelectedRouterId(String? id, [String? tenantId]) async {
    final effectiveTenant = tenantId ?? getUser()?.tenantId;
    final key = _getSelectedRouterKey(effectiveTenant);
    if (id == null || id.isEmpty) {
      await _prefs.remove(key);
      if (effectiveTenant == null) {
        await _prefs.remove(_selectedRouterIdKey);
      }
    } else {
      await _prefs.setString(key, id);
      if (effectiveTenant == null) {
        await _prefs.setString(_selectedRouterIdKey, id);
      }
    }
  }

  Future<void> clearRoutersCache([String? tenantId]) async {
    if (tenantId != null && tenantId.isNotEmpty) {
      await _prefs.remove(_getRoutersKey(tenantId));
      await _prefs.remove(_getSelectedRouterKey(tenantId));
    }
    final allKeys = _prefs.getKeys().where((k) => k.startsWith(_routersKey) || k.startsWith(_selectedRouterIdKey)).toList();
    for (final k in allKeys) {
      await _prefs.remove(k);
    }
  }

  // --- Local Sales History ---
  List<SaleReceiptModel> getSalesHistory() {
    final raw = _prefs.getStringList(_salesHistoryKey) ?? [];
    return raw.map((str) {
      final json = jsonDecode(str) as Map<String, dynamic>;
      return SaleReceiptModel(
        invoiceNumber: json['invoiceNumber'] as String,
        serialNumber: json['serialNumber'] as String,
        username: json['username'] as String,
        password: json['password'] as String?,
        profileName: json['profileName'] as String,
        amount: (json['amount'] as num).toDouble(),
        currency: json['currency'] as String,
        paymentMethod: json['paymentMethod'] as String,
        soldAt: DateTime.parse(json['soldAt'] as String),
        cashierName: json['cashierName'] as String,
        customerPhone: json['customerPhone'] as String?,
        isOffline: json['isOffline'] as bool? ?? false,
      );
    }).toList();
  }

  Future<void> addSaleReceipt(SaleReceiptModel receipt) async {
    final raw = _prefs.getStringList(_salesHistoryKey) ?? [];
    final json = {
      'invoiceNumber': receipt.invoiceNumber,
      'serialNumber': receipt.serialNumber,
      'username': receipt.username,
      'password': receipt.password,
      'profileName': receipt.profileName,
      'amount': receipt.amount,
      'currency': receipt.currency,
      'paymentMethod': receipt.paymentMethod,
      'soldAt': receipt.soldAt.toIso8601String(),
      'cashierName': receipt.cashierName,
      'customerPhone': receipt.customerPhone,
      'isOffline': receipt.isOffline,
    };
    raw.insert(0, jsonEncode(json)); // Most recent first
    if (raw.length > 500) raw.removeRange(500, raw.length); // Cap at 500 records
    await _prefs.setStringList(_salesHistoryKey, raw);
  }

  // --- Cached Tenant Quota & Subscription ---
  static const String _quotaKey = 'cached_tenant_quota';

  String _getQuotaKey(String? tenantId) =>
      (tenantId != null && tenantId.isNotEmpty) ? '${_quotaKey}_$tenantId' : _quotaKey;

  TenantQuotaModel? getTenantQuota([String? expectedTenantId]) {
    final hasExpectedTenant = expectedTenantId != null && expectedTenantId.isNotEmpty;
    final raw = hasExpectedTenant
        ? _prefs.getString(_getQuotaKey(expectedTenantId))
        : _prefs.getString(_quotaKey);
    if (raw == null) return null;
    try {
      final model = TenantQuotaModel.fromJson(jsonDecode(raw) as Map<String, dynamic>);
      if (hasExpectedTenant &&
          model.tenantId != null &&
          model.tenantId!.isNotEmpty &&
          model.tenantId != expectedTenantId) {
        return null; // Mismatched tenant: do not leak another tenant's cached quota
      }
      return model;
    } catch (_) {
      return null;
    }
  }

  Future<void> setTenantQuota(TenantQuotaModel quota, [String? tenantId]) async {
    final effectiveTenantId = tenantId ?? quota.tenantId;
    final jsonStr = jsonEncode(quota.toJson());
    if (effectiveTenantId != null && effectiveTenantId.isNotEmpty) {
      await _prefs.setString(_getQuotaKey(effectiveTenantId), jsonStr);
    }
    await _prefs.setString(_quotaKey, jsonStr);
  }

  Future<void> clearTenantQuota([String? tenantId]) async {
    if (tenantId != null && tenantId.isNotEmpty) {
      await _prefs.remove(_getQuotaKey(tenantId));
    }
    final keys = _prefs.getKeys().where((k) => k.startsWith(_quotaKey)).toList();
    for (final k in keys) {
      await _prefs.remove(k);
    }
  }

  // --- Theme Mode Persistence ---
  String getThemeMode() {
    return _prefs.getString(_themeModeKey) ?? 'system';
  }

  Future<void> setThemeMode(String mode) async {
    await _prefs.setString(_themeModeKey, mode);
  }

  // --- Locale Persistence ---
  String getLocaleCode() {
    final saved = _prefs.getString(_localeCodeKey);
    if (saved == 'ar' || saved == 'en') {
      return saved!;
    }
    return 'ar';
  }

  Future<void> setLocaleCode(String code) async {
    final normalized = (code == 'en') ? 'en' : 'ar';
    await _prefs.setString(_localeCodeKey, normalized);
  }

  // --- Custom & Imported Card Templates Persistence ---
  static const String _pinnedTemplateIdKey = 'pinned_card_template_id';
  static const String _selectedStudioTemplateIdKey = 'selected_studio_template_id';
  static const String _studioQuantityKey = 'card_studio_quantity';
  static const String _studioCredentialModeKey = 'card_studio_credential_mode';
  static const String _studioPrintLayoutKey = 'card_studio_print_layout';
  static const String _studioIsCustomGridKey = 'card_studio_is_custom_grid';
  static const String _studioCustomColsKey = 'card_studio_custom_cols';
  static const String _studioCustomRowsKey = 'card_studio_custom_rows';
  static const String _studioCustomMarginKey = 'card_studio_custom_margin';
  static const String _studioCustomColorsKey = 'card_studio_custom_colors';

  int? getStudioQuantity() => _prefs.getInt(_studioQuantityKey);
  Future<void> setStudioQuantity(int qty) => _prefs.setInt(_studioQuantityKey, qty);

  int? getStudioCredentialMode() => _prefs.getInt(_studioCredentialModeKey);
  Future<void> setStudioCredentialMode(int mode) => _prefs.setInt(_studioCredentialModeKey, mode);

  String? getStudioPrintLayout() => _prefs.getString(_studioPrintLayoutKey);
  Future<void> setStudioPrintLayout(String layout) => _prefs.setString(_studioPrintLayoutKey, layout);

  bool? getStudioIsCustomGrid() => _prefs.getBool(_studioIsCustomGridKey);
  Future<void> setStudioIsCustomGrid(bool isCustom) => _prefs.setBool(_studioIsCustomGridKey, isCustom);

  int? getStudioCustomCols() => _prefs.getInt(_studioCustomColsKey);
  Future<void> setStudioCustomCols(int cols) => _prefs.setInt(_studioCustomColsKey, cols);

  int? getStudioCustomRows() => _prefs.getInt(_studioCustomRowsKey);
  Future<void> setStudioCustomRows(int rows) => _prefs.setInt(_studioCustomRowsKey, rows);

  double? getStudioCustomMargin() => _prefs.getDouble(_studioCustomMarginKey);
  Future<void> setStudioCustomMargin(double margin) => _prefs.setDouble(_studioCustomMarginKey, margin);

  Map<String, dynamic>? getStudioCustomColors() {
    final raw = _prefs.getString(_studioCustomColorsKey);
    if (raw == null || raw.isEmpty) return null;
    try {
      return Map<String, dynamic>.from(jsonDecode(raw) as Map);
    } catch (_) {
      return null;
    }
  }

  Future<void> setStudioCustomColors(Map<String, dynamic>? colors) async {
    if (colors == null || colors.isEmpty) {
      await _prefs.remove(_studioCustomColorsKey);
    } else {
      await _prefs.setString(_studioCustomColorsKey, jsonEncode(colors));
    }
  }

  String? getPinnedTemplateId() {
    return _prefs.getString(_pinnedTemplateIdKey);
  }

  Future<void> setPinnedTemplateId(String? id) async {
    if (id == null || id.isEmpty) {
      await _prefs.remove(_pinnedTemplateIdKey);
    } else {
      await _prefs.setString(_pinnedTemplateIdKey, id);
    }
  }

  String? getSelectedStudioTemplateId() {
    return _prefs.getString(_selectedStudioTemplateIdKey);
  }

  Future<void> setSelectedStudioTemplateId(String? id) async {
    if (id == null || id.isEmpty) {
      await _prefs.remove(_selectedStudioTemplateIdKey);
    } else {
      await _prefs.setString(_selectedStudioTemplateIdKey, id);
    }
  }

  List<CardTemplateModel> getCustomTemplates() {
    final raw = _prefs.getString(_customTemplatesKey);
    if (raw == null || raw.isEmpty) return [];
    try {
      final list = jsonDecode(raw);
      if (list is List) {
        return list
            .whereType<Map<String, dynamic>>()
            .map((t) => CardTemplateModel.fromJson(t))
            .toList();
      }
    } catch (_) {}
    return [];
  }

  CardTemplateModel? getPinnedTemplate() {
    final templates = getCustomTemplates();
    final pinnedId = getPinnedTemplateId();
    if (pinnedId != null && pinnedId.isNotEmpty) {
      final found = templates.where((t) => t.id == pinnedId).firstOrNull;
      if (found != null) return found;
      // Also check built-in catalog if pinned template is a built-in template
      final builtInCatalog = CardTemplateImportService.getBuiltInCatalog();
      final foundBuiltIn = builtInCatalog.where((t) => t.id == pinnedId).firstOrNull;
      if (foundBuiltIn != null) return foundBuiltIn;
    }
    return templates.where((t) => t.isDefault).firstOrNull;
  }

  CardTemplateModel? getActiveOrPinnedTemplate() {
    final studioId = getSelectedStudioTemplateId();
    if (studioId != null && studioId.isNotEmpty) {
      final templates = getCustomTemplates();
      final found = templates.where((t) => t.id == studioId).firstOrNull;
      if (found != null) return found;
      final builtInCatalog = CardTemplateImportService.getBuiltInCatalog();
      final foundBuiltIn = builtInCatalog.where((t) => t.id == studioId).firstOrNull;
      if (foundBuiltIn != null) return foundBuiltIn;
    }
    final pinned = getPinnedTemplate();
    if (pinned != null) return pinned;

    // Fallback to built-in default catalog template
    final builtInCatalog = CardTemplateImportService.getBuiltInCatalog();
    return builtInCatalog.where((t) => t.isDefault).firstOrNull ?? builtInCatalog.firstOrNull;
  }

  Future<void> setTemplateAsDefault(String templateId) async {
    final current = getCustomTemplates();
    for (int i = 0; i < current.length; i++) {
      final isDef = current[i].id == templateId;
      current[i] = current[i].copyWith(isDefault: isDef);
    }
    final raw = jsonEncode(current.map((t) => t.toJson()).toList());
    await _prefs.setString(_customTemplatesKey, raw);
    await setPinnedTemplateId(templateId);
  }

  Future<void> saveCustomTemplate(CardTemplateModel tpl) async {
    final current = getCustomTemplates();
    final idx = current.indexWhere((t) => (tpl.id.isNotEmpty && t.id == tpl.id) || t.name == tpl.name);
    if (tpl.isDefault) {
      for (int i = 0; i < current.length; i++) {
        if (i != idx) {
          current[i] = current[i].copyWith(isDefault: false);
        }
      }
      if (tpl.id.isNotEmpty) {
        await setPinnedTemplateId(tpl.id);
      }
    }
    if (idx != -1) {
      current[idx] = tpl;
    } else {
      current.add(tpl);
    }
    final raw = jsonEncode(current.map((t) => t.toJson()).toList());
    await _prefs.setString(_customTemplatesKey, raw);
  }

  Future<void> deleteCustomTemplate(String id) async {
    final current = getCustomTemplates();
    current.removeWhere((t) => t.id == id);
    if (getPinnedTemplateId() == id) {
      await setPinnedTemplateId(null);
    }
    final raw = jsonEncode(current.map((t) => t.toJson()).toList());
    await _prefs.setString(_customTemplatesKey, raw);
  }

  // --- Hotspot Portal Customization Persistence ---
  static const String _hotspotCustomNetworkNameKey = 'hotspot_custom_network_name';
  static const String _hotspotLoginMethodKey = 'hotspot_login_method';
  static const String _hotspotPresetKey = 'hotspot_selected_preset';

  String? getHotspotNetworkName() {
    return _prefs.getString(_hotspotCustomNetworkNameKey);
  }

  Future<void> setHotspotNetworkName(String name) async {
    await _prefs.setString(_hotspotCustomNetworkNameKey, name);
  }

  String? getHotspotLoginMethod() {
    return _prefs.getString(_hotspotLoginMethodKey);
  }

  Future<void> setHotspotLoginMethod(String method) async {
    await _prefs.setString(_hotspotLoginMethodKey, method);
  }

  String? getHotspotPreset() {
    return _prefs.getString(_hotspotPresetKey);
  }

  Future<void> setHotspotPreset(String preset) async {
    await _prefs.setString(_hotspotPresetKey, preset);
  }

  // --- Card Registration QR Requirement ---
  static const String _cardQrRegistrationEnabledKey = 'card_qr_registration_enabled';

  bool getCardQrRegistrationEnabled() {
    return _prefs.getBool(_cardQrRegistrationEnabledKey) ?? true;
  }

  Future<void> setCardQrRegistrationEnabled(bool enabled) async {
    await _prefs.setBool(_cardQrRegistrationEnabledKey, enabled);
  }
}
