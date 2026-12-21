class RouterInterfaceModel {
  final String? id;
  final String name;
  final String type;
  final bool running;
  final bool disabled;
  final String? macAddress;
  final String? comment;
  final int? mtu;

  const RouterInterfaceModel({
    this.id,
    required this.name,
    required this.type,
    this.running = false,
    this.disabled = false,
    this.macAddress,
    this.comment,
    this.mtu,
  });

  factory RouterInterfaceModel.fromJson(Map<String, dynamic> json) {
    return RouterInterfaceModel(
      id: json['id'] as String?,
      name: json['name'] as String? ?? '',
      type: json['type'] as String? ?? 'ether',
      running: json['running'] == true || json['running'] == 'true',
      disabled: json['disabled'] == true || json['disabled'] == 'true',
      macAddress: json['macAddress'] as String?,
      comment: json['comment'] as String?,
      mtu: json['mtu'] is int ? json['mtu'] as int : null,
    );
  }

  Map<String, dynamic> toJson() => {
    if (id != null) 'id': id,
    'name': name,
    'type': type,
    'running': running,
    'disabled': disabled,
    if (macAddress != null) 'macAddress': macAddress,
    if (comment != null) 'comment': comment,
    if (mtu != null) 'mtu': mtu,
  };
}

class RouterIpAddressModel {
  final String? id;
  final String address;
  final String? network;
  final String interface;
  final bool disabled;
  final String? comment;

  const RouterIpAddressModel({
    this.id,
    required this.address,
    this.network,
    required this.interface,
    this.disabled = false,
    this.comment,
  });

  factory RouterIpAddressModel.fromJson(Map<String, dynamic> json) {
    return RouterIpAddressModel(
      id: json['id'] as String?,
      address: json['address'] as String? ?? '',
      network: json['network'] as String?,
      interface: json['interface'] as String? ?? '',
      disabled: json['disabled'] == true || json['disabled'] == 'true',
      comment: json['comment'] as String?,
    );
  }

  Map<String, dynamic> toJson() => {
    if (id != null) 'id': id,
    'address': address,
    if (network != null) 'network': network,
    'interface': interface,
    'disabled': disabled,
    if (comment != null) 'comment': comment,
  };
}

/// One `/ip/hotspot` (Hotspot SERVER) row carried by a discovery snapshot.
///
/// Historically the mobile client shipped only the server NAME (`{'name': h}`),
/// which the backend can neither scope to an intended interface nor remove by
/// id — that payload is rejected fail-closed upstream (R1). Every row now
/// carries the full RouterOS attributes the read actually returned; `id`,
/// `interface` and `profile` stay nullable so a PARTIAL row remains visible
/// (and the backend can name the missing field) instead of being dropped.
class HotspotServerModel {
  final String? id;
  final String name;
  final String? interface;
  final String? profile;
  final String? addressPool;
  final bool disabled;
  final String? comment;

  const HotspotServerModel({
    this.id,
    required this.name,
    this.interface,
    this.profile,
    this.addressPool,
    this.disabled = false,
    this.comment,
  });

  factory HotspotServerModel.fromJson(Map<String, dynamic> json) {
    String? trimmed(dynamic value) {
      final text = value?.toString().trim();
      return (text == null || text.isEmpty) ? null : text;
    }

    final rawId = trimmed(json['id']) ?? trimmed(json['.id']);
    return HotspotServerModel(
      id: rawId,
      name: json['name']?.toString() ?? '',
      interface: trimmed(json['interface']),
      profile: trimmed(json['profile']),
      addressPool: trimmed(json['address-pool']) ?? trimmed(json['addressPool']),
      disabled:
          json['disabled'] == true ||
          json['disabled'] == 'true' ||
          json['disabled'] == 'yes',
      comment: trimmed(json['comment']),
    );
  }

  /// Only attributes the backend contract knows are emitted; a field the read
  /// did not provide is OMITTED (never sent as an empty string), so the
  /// backend can still tell "absent" from "present".
  Map<String, dynamic> toJson() => {
    if (id != null && id!.isNotEmpty) 'id': id,
    'name': name,
    if (interface != null && interface!.isNotEmpty) 'interface': interface,
    if (profile != null && profile!.isNotEmpty) 'profile': profile,
    if (addressPool != null && addressPool!.isNotEmpty) 'addressPool': addressPool,
    'disabled': disabled,
    if (comment != null && comment!.isNotEmpty) 'comment': comment,
  };
}

class RouterDiscoverySnapshotModel {
  final List<RouterInterfaceModel> interfaces;
  final List<RouterIpAddressModel> ipAddresses;
  final List<String> bridges;
  /// Hotspot SERVER rows (`/ip/hotspot`) with their full attributes — the
  /// backend scopes conflicts to an interface and targets removals by id from
  /// these (R1). A row without `interface`/`id` stays visible but can never
  /// authorize a blind add or removal downstream.
  final List<HotspotServerModel> hotspotServers;
  final String version;
  final int cpuLoad;
  final String uptime;
  final List<Map<String, dynamic>> bridgePorts;
  final List<Map<String, dynamic>> dhcpServers;
  final List<Map<String, dynamic>> dhcpClients;
  final List<Map<String, dynamic>> dhcpNetworks;
  final List<Map<String, dynamic>> pools;
  /// PPPoE clients read from `/interface/pppoe-client` at discovery time.
  /// `null` = the read did not happen (legacy snapshots) and must stay
  /// NOT_READ downstream — it is omitted from `toJson` so field presence can
  /// never fake a proven empty collection. A real read always yields a list
  /// (possibly `[]`), with its OK/FAILED state recorded in `collectionReads`.
  final List<Map<String, dynamic>>? pppoeClients;
  final List<Map<String, dynamic>> natRules;
  final List<Map<String, dynamic>> filterRules;
  final List<Map<String, dynamic>> mangleRules;
  final List<Map<String, dynamic>> routes;
  /// Hotspot SERVER-profile rows (`/ip/hotspot/profile`).
  ///
  /// Sent under the backend's tracked key `hotspotServerProfiles` (the
  /// historical `hotspotProfiles` key is still ACCEPTED on read, see
  /// `fromJson`): claiming an 'OK' read for a key the rows never travel under
  /// would fabricate a proven-empty profile list (R2).
  final List<Map<String, dynamic>> hotspotServerProfiles;
  final List<Map<String, dynamic>> hotspotUserProfiles;
  /// GLOBAL Hotspot users (`/ip/hotspot/user`) read at discovery time.
  ///
  /// `null` = the read did not happen / failed and the field is OMITTED from
  /// `toJson`, so "unread" can never read as "no user references this profile"
  /// (R3 — a static card keeps `profile=<name>` while offline, and zero active
  /// sessions proves nothing about it). A real read always yields a list
  /// (possibly `[]`), with its OK/FAILED state recorded in `collectionReads`.
  final List<Map<String, dynamic>>? hotspotUsers;
  final Map<String, dynamic>? dns;
  /// Raw rows of the ROS7 `/system/ntp/client/servers` table.
  /// `null` = read not possible / unknown state (must never be treated as empty).
  final List<Map<String, dynamic>>? ntpServers;
  /// Proven count of ACTIVE Hotspot sessions read from `/ip/hotspot/active`
  /// at discovery time. `null` = the read failed or never ran (unknown
  /// state) and the field is OMITTED from `toJson`, so the backend can never
  /// mistake "unread" for "nobody is connected" when deciding whether its
  /// CLEAN_SETUP cleanup may remove a foreign Hotspot server.
  final int? activeHotspotSessionsCount;
  final String? snapshotHash;
  final DateTime? discoveredAt;
  final bool isComplete;

  /// Per-collection read state captured at discovery time, keyed by the
  /// backend's snapshot collection keys (interfaces, pools, natRules, ...):
  ///
  ///  - 'OK'       -> the read succeeded (an empty list is proven absence).
  ///  - 'FAILED'   -> the read was attempted and failed (state UNKNOWN).
  ///  - 'NOT_READ' -> the read was never attempted.
  ///
  /// Only 'OK' may authorize proving that a unique resource is absent. `null`
  /// means the snapshot carries no read metadata (legacy snapshots); the
  /// backend then falls back to field presence.
  final Map<String, String>? collectionReads;

  const RouterDiscoverySnapshotModel({
    required this.interfaces,
    required this.ipAddresses,
    required this.bridges,
    required this.hotspotServers,
    this.version = '',
    this.cpuLoad = 0,
    this.uptime = '',
    this.bridgePorts = const [],
    this.dhcpServers = const [],
    this.dhcpClients = const [],
    this.dhcpNetworks = const [],
    this.pools = const [],
    this.pppoeClients,
    this.natRules = const [],
    this.filterRules = const [],
    this.mangleRules = const [],
    this.routes = const [],
    this.hotspotServerProfiles = const [],
    this.hotspotUserProfiles = const [],
    this.hotspotUsers,
    this.dns,
    this.ntpServers,
    this.activeHotspotSessionsCount,
    this.snapshotHash,
    this.discoveredAt,
    this.isComplete = true,
    this.collectionReads,
  });

  factory RouterDiscoverySnapshotModel.fromJson(Map<String, dynamic> json) {
    final ifacesRaw = json['interfaces'] as List<dynamic>? ?? [];
    final ipsRaw = json['ipAddresses'] as List<dynamic>? ?? [];
    final bridgesRaw = json['bridges'] as List<dynamic>? ?? [];
    final hsRaw = json['hotspotServers'] as List<dynamic>? ?? [];
    final res = json['resource'] as Map<String, dynamic>? ?? {};

    List<Map<String, dynamic>> parseMapList(dynamic listRaw) {
      if (listRaw is List) {
        return listRaw
            .whereType<Map<String, dynamic>>()
            .toList();
      }
      return const [];
    }

    return RouterDiscoverySnapshotModel(
      interfaces: ifacesRaw.map((e) => RouterInterfaceModel.fromJson(e as Map<String, dynamic>)).toList(),
      ipAddresses: ipsRaw.map((e) => RouterIpAddressModel.fromJson(e as Map<String, dynamic>)).toList(),
      bridges: bridgesRaw.map((e) {
        if (e is Map) return (e['name'] ?? '').toString();
        return e.toString();
      }).where((s) => s.isNotEmpty).toList(),
      hotspotServers: hsRaw.map((e) {
        if (e is Map) {
          return HotspotServerModel.fromJson(Map<String, dynamic>.from(e));
        }
        // Legacy producer: a bare name string. Kept VISIBLE (so the operator
        // still sees what arrived) but without `interface`/`id` it can never
        // authorize a blind add or a removal downstream.
        return HotspotServerModel(name: e.toString());
      }).toList(),
      version: res['version']?.toString() ?? json['version']?.toString() ?? '',
      cpuLoad: res['cpuLoad'] is int ? res['cpuLoad'] as int : (int.tryParse(json['cpuLoad']?.toString() ?? '') ?? 0),
      uptime: res['uptime']?.toString() ?? json['uptime']?.toString() ?? '',
      bridgePorts: parseMapList(json['bridgePorts']),
      dhcpServers: parseMapList(json['dhcpServers']),
      dhcpClients: parseMapList(json['dhcpClients']),
      dhcpNetworks: parseMapList(json['dhcpNetworks']),
      pools: parseMapList(json['pools']),
      pppoeClients: json['pppoeClients'] is List ? parseMapList(json['pppoeClients']) : null,
      natRules: parseMapList(json['natRules']),
      filterRules: parseMapList(json['filterRules']),
      mangleRules: parseMapList(json['mangleRules']),
      routes: parseMapList(json['routes']),
      // R2: the NEW key is the contract; older payloads still carry the rows
      // under `hotspotProfiles`. One explicit precedence (new key wins as a
      // whole) — the two lists are never merged.
      hotspotServerProfiles: parseMapList(
        json['hotspotServerProfiles'] is List
            ? json['hotspotServerProfiles']
            : json['hotspotProfiles'],
      ),
      hotspotUserProfiles: parseMapList(json['hotspotUserProfiles']),
      // Malformed / absent value stays null (unknown state) — never coerced
      // to `[]`, which would read as "no user references any profile" (R3).
      hotspotUsers:
          json['hotspotUsers'] is List ? parseMapList(json['hotspotUsers']) : null,
      dns: json['dns'] as Map<String, dynamic>?,
      ntpServers: json['ntpServers'] is List ? parseMapList(json['ntpServers']) : null,
      // Malformed / absent value stays null (unknown state) — never coerced.
      activeHotspotSessionsCount:
          json['activeHotspotSessionsCount'] is num
              ? (json['activeHotspotSessionsCount'] as num).toInt()
              : null,
      snapshotHash: json['snapshotHash'] as String?,
      discoveredAt: json['discoveredAt'] != null ? DateTime.tryParse(json['discoveredAt'].toString()) : null,
      isComplete: json['isComplete'] as bool? ?? true,
      collectionReads: normalizeCollectionReads(json['collectionReads']),
    );
  }

  /// Validates untrusted `collectionReads` metadata: only the three known
  /// states survive, malformed entries are dropped (never mistaken for a
  /// successful read), and an absent/empty map yields null.
  static Map<String, String>? normalizeCollectionReads(dynamic raw) {
    if (raw is! Map) return null;
    const validStates = {'OK', 'FAILED', 'NOT_READ'};
    final out = <String, String>{};
    raw.forEach((key, value) {
      if (key is String && value is String && validStates.contains(value)) {
        out[key] = value;
      }
    });
    return out.isEmpty ? null : out;
  }

  Map<String, dynamic> toJson() => {
    'interfaces': interfaces.map((i) => i.toJson()).toList(),
    'ipAddresses': ipAddresses.map((a) => a.toJson()).toList(),
    'bridges': bridges.map((b) => {'name': b}).toList(),
    'bridgePorts': bridgePorts,
    'dhcpServers': dhcpServers,
    'dhcpClients': dhcpClients,
    'dhcpNetworks': dhcpNetworks,
    'pools': pools,
    // Omitted when the PPPoE table was never read: the backend then keeps
    // NOT_READ instead of treating field presence as a proven empty list.
    if (pppoeClients != null) 'pppoeClients': pppoeClients,
    'natRules': natRules,
    'filterRules': filterRules,
    'mangleRules': mangleRules,
    'routes': routes,
    'hotspotServers': hotspotServers.map((h) => h.toJson()).toList(),
    'hotspotServerProfiles': hotspotServerProfiles,
    'hotspotUserProfiles': hotspotUserProfiles,
    // Omitted when the users table was never read: the backend then keeps the
    // state UNKNOWN instead of treating an unread list as "nobody uses this
    // profile" (R3 fail-closed).
    if (hotspotUsers != null) 'hotspotUsers': hotspotUsers,
    if (dns != null) 'dns': dns,
    // Omitted when the NTP table could not be read: the API then treats the NTP
    // state as UNKNOWN instead of falsely assuming "router has no servers".
    if (ntpServers != null) 'ntpServers': ntpServers,
    // Omitted when the sessions table could not be read: the backend then
    // keeps the state UNKNOWN instead of assuming "0 sessions online".
    if (activeHotspotSessionsCount != null)
      'activeHotspotSessionsCount': activeHotspotSessionsCount,
    'resource': {
      'version': version,
      'cpuLoad': cpuLoad,
      'uptime': uptime,
    },
    if (snapshotHash != null) 'snapshotHash': snapshotHash,
    if (discoveredAt != null) 'discoveredAt': discoveredAt!.toIso8601String(),
    'isComplete': isComplete,
    if (collectionReads != null) 'collectionReads': collectionReads,
  };
}

class ProvisionWarningModel {
  final String type;
  final String severity; // 'INFO' | 'WARNING' | 'CRITICAL'
  final String message;
  final String? suggestedAction;

  const ProvisionWarningModel({
    required this.type,
    required this.severity,
    required this.message,
    this.suggestedAction,
  });

  factory ProvisionWarningModel.fromJson(Map<String, dynamic> json) {
    return ProvisionWarningModel(
      type: json['type'] as String? ?? 'GENERAL',
      severity: json['severity'] as String? ?? 'WARNING',
      message: json['message'] as String? ?? '',
      suggestedAction: json['suggestedAction'] as String?,
    );
  }
}

class ProvisionConflictResolutionOption {
  final String type; // 'SELECT_HOST' | 'SELECT_INTERFACE'
  final String label;
  final String? host;
  final String? interfaceName;

  const ProvisionConflictResolutionOption({
    required this.type,
    required this.label,
    this.host,
    this.interfaceName,
  });

  factory ProvisionConflictResolutionOption.fromJson(Map<String, dynamic> json) {
    return ProvisionConflictResolutionOption(
      type: json['type'] as String? ?? 'SELECT_HOST',
      label: json['label'] as String? ?? '',
      host: json['host'] as String?,
      interfaceName: json['interfaceName'] as String?,
    );
  }
}

class ProvisionConflictModel {
  static const Set<String> hardBlockingResources = {
    'MANAGEMENT_PORT_BRIDGED',
    'MANAGEMENT_BRIDGE_DEPLETED',
    'MANAGEMENT_PATH_INDETERMINATE',
    'WAN_MANAGEMENT_LOCKOUT',
    'WAN_LAN_OVERLAP',
    'WAN_BRIDGE_CONFLICT',
  };

  final String resource;
  final String existingValue;
  final String proposedValue;
  final String details;
  final bool isOverridable;
  final List<ProvisionConflictResolutionOption> resolutionOptions;

  const ProvisionConflictModel({
    required this.resource,
    required this.existingValue,
    required this.proposedValue,
    required this.details,
    this.isOverridable = true,
    this.resolutionOptions = const [],
  });

  factory ProvisionConflictModel.fromJson(Map<String, dynamic> json) {
    final resource = json['resource'] as String? ?? '';
    final optsRaw = json['resolutionOptions'] as List<dynamic>? ?? const [];
    return ProvisionConflictModel(
      resource: resource,
      existingValue: json['existingValue'] as String? ?? '',
      proposedValue: json['proposedValue'] as String? ?? '',
      details: json['details'] as String? ?? '',
      isOverridable: json['isOverridable'] as bool? ?? !hardBlockingResources.contains(resource),
      resolutionOptions: optsRaw
          .whereType<Map<String, dynamic>>()
          .map(ProvisionConflictResolutionOption.fromJson)
          .toList(),
    );
  }
}

class PlannedStepModel {
  final String id;
  final String stage;
  final String title;
  final String description;

  const PlannedStepModel({
    required this.id,
    required this.stage,
    required this.title,
    required this.description,
  });

  factory PlannedStepModel.fromJson(Map<String, dynamic> json) {
    return PlannedStepModel(
      id: json['id'] as String? ?? '',
      stage: json['stage'] as String? ?? '',
      title: json['title'] as String? ?? '',
      description: json['description'] as String? ?? '',
    );
  }
}

class GeneratedCommandModel {
  final String stage;
  final String command;
  final String? description;

  const GeneratedCommandModel({
    required this.stage,
    required this.command,
    this.description,
  });

  factory GeneratedCommandModel.fromJson(Map<String, dynamic> json) {
    return GeneratedCommandModel(
      stage: json['stage'] as String? ?? '',
      command: json['command'] as String? ?? '',
      description: json['description'] as String?,
    );
  }
}

class SecurityPolicyReportItemModel {
  final String id;
  final String name;
  final String category; // 'SHARING_PREVENTION' | 'ACCESS_CONTROL' | 'ACCOUNTING_PROTECTION'
  final String status; // 'ACTIVE_ON_ROUTER' | 'PROPOSED' | 'DISABLED' | 'UNSUPPORTED'
  final bool isSupported;
  final String description;
  final String realisticEffect;
  final String knownLimitations;

  const SecurityPolicyReportItemModel({
    required this.id,
    required this.name,
    required this.category,
    required this.status,
    required this.isSupported,
    required this.description,
    required this.realisticEffect,
    required this.knownLimitations,
  });

  factory SecurityPolicyReportItemModel.fromJson(Map<String, dynamic> json) {
    return SecurityPolicyReportItemModel(
      id: json['id'] as String? ?? '',
      name: json['name'] as String? ?? '',
      category: json['category'] as String? ?? 'SHARING_PREVENTION',
      status: json['status'] as String? ?? 'PROPOSED',
      isSupported: json['isSupported'] as bool? ?? true,
      description: json['description'] as String? ?? '',
      realisticEffect: json['realisticEffect'] as String? ?? '',
      knownLimitations: json['knownLimitations'] as String? ?? '',
    );
  }
}

class SecurityPoliciesConfigModel {
  final bool antiTethering;
  final bool clientIsolation;
  final bool protectManagementAccess;
  final bool forceRouterDns;
  final bool enforceSingleDevice;
  final bool blockUnauthenticatedBypass;

  const SecurityPoliciesConfigModel({
    this.antiTethering = true,
    this.clientIsolation = true,
    this.protectManagementAccess = true,
    this.forceRouterDns = true,
    this.enforceSingleDevice = true,
    this.blockUnauthenticatedBypass = true,
  });

  Map<String, dynamic> toJson() {
    return {
      'antiTethering': antiTethering,
      'clientIsolation': clientIsolation,
      'protectManagementAccess': protectManagementAccess,
      'forceRouterDns': forceRouterDns,
      'enforceSingleDevice': enforceSingleDevice,
      'blockUnauthenticatedBypass': blockUnauthenticatedBypass,
    };
  }

  SecurityPoliciesConfigModel copyWith({
    bool? antiTethering,
    bool? clientIsolation,
    bool? protectManagementAccess,
    bool? forceRouterDns,
    bool? enforceSingleDevice,
    bool? blockUnauthenticatedBypass,
  }) {
    return SecurityPoliciesConfigModel(
      antiTethering: antiTethering ?? this.antiTethering,
      clientIsolation: clientIsolation ?? this.clientIsolation,
      protectManagementAccess: protectManagementAccess ?? this.protectManagementAccess,
      forceRouterDns: forceRouterDns ?? this.forceRouterDns,
      enforceSingleDevice: enforceSingleDevice ?? this.enforceSingleDevice,
      blockUnauthenticatedBypass: blockUnauthenticatedBypass ?? this.blockUnauthenticatedBypass,
    );
  }
}

class ProvisionPreviewResponse {
  final String template;
  final String routerVersion;
  final List<PlannedStepModel> plannedSteps;
  final List<GeneratedCommandModel> generatedCommands;
  final List<SecurityPolicyReportItemModel> securityPoliciesReport;
  final List<ProvisionWarningModel> warnings;
  final List<ProvisionConflictModel> conflicts;
  final bool canProceed;
  final bool requiresCleanConfirmation;
  final bool backupRecommended;
  final Map<String, dynamic>? planToken;

  const ProvisionPreviewResponse({
    required this.template,
    required this.routerVersion,
    required this.plannedSteps,
    required this.generatedCommands,
    this.securityPoliciesReport = const [],
    required this.warnings,
    required this.conflicts,
    required this.canProceed,
    required this.requiresCleanConfirmation,
    required this.backupRecommended,
    this.planToken,
  });

  factory ProvisionPreviewResponse.fromJson(Map<String, dynamic> json) {
    final stepsRaw = json['plannedSteps'] as List<dynamic>? ?? [];
    final cmdsRaw = json['generatedCommands'] as List<dynamic>? ?? [];
    final secRaw = json['securityPoliciesReport'] as List<dynamic>? ?? [];
    final warnsRaw = json['warnings'] as List<dynamic>? ?? [];
    final confsRaw = json['conflicts'] as List<dynamic>? ?? [];

    return ProvisionPreviewResponse(
      template: json['template'] as String? ?? 'CLEAN_SETUP',
      routerVersion: json['routerVersion'] as String? ?? 'V7',
      plannedSteps: stepsRaw.map((e) => PlannedStepModel.fromJson(e as Map<String, dynamic>)).toList(),
      generatedCommands: cmdsRaw.map((e) => GeneratedCommandModel.fromJson(e as Map<String, dynamic>)).toList(),
      securityPoliciesReport: secRaw.map((e) => SecurityPolicyReportItemModel.fromJson(e as Map<String, dynamic>)).toList(),
      warnings: warnsRaw.map((e) => ProvisionWarningModel.fromJson(e as Map<String, dynamic>)).toList(),
      conflicts: confsRaw.map((e) => ProvisionConflictModel.fromJson(e as Map<String, dynamic>)).toList(),
      canProceed: json['canProceed'] as bool? ?? false,
      requiresCleanConfirmation: json['requiresCleanConfirmation'] as bool? ?? false,
      backupRecommended: json['backupRecommended'] as bool? ?? true,
      planToken: json['planToken'] as Map<String, dynamic>?,
    );
  }
}

class ExecutedStageLogModel {
  final String stage;
  final String? command;

  /// COMMAND_SENT | COMMAND_ACCEPTED | VERIFIED | SKIPPED_VERIFIED |
  /// FAILED | UNKNOWN | SKIPPED | SUCCESS (legacy payloads only)
  final String status;
  final String? error;
  final String timestamp;

  const ExecutedStageLogModel({
    required this.stage,
    this.command,
    required this.status,
    this.error,
    required this.timestamp,
  });

  factory ExecutedStageLogModel.fromJson(Map<String, dynamic> json) {
    return ExecutedStageLogModel(
      stage: json['stage'] as String? ?? '',
      command: json['command'] as String?,
      // Never assume success when the producer omitted the status.
      status: json['status'] as String? ?? 'UNKNOWN',
      error: json['error'] as String?,
      timestamp: json['timestamp'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {
    'stage': stage,
    if (command != null) 'command': command,
    'status': status,
    if (error != null) 'error': error,
    'timestamp': timestamp,
  };
}

/// A single post-execution verification result for one planned setting.
///
/// [state] is one of:
///  - `VERIFIED` : the live router state was read and matches the signed plan.
///  - `FAILED`   : the live router state was read and does NOT match the plan
///                 (or the required object is missing entirely).
///  - `UNKNOWN`  : the state could not be read or compared. NEVER a success.
class ProvisionCheckModel {
  final String key;
  final String label;
  final String state;
  final String detail;
  final bool required;

  const ProvisionCheckModel({
    required this.key,
    required this.label,
    required this.state,
    this.detail = '',
    this.required = true,
  });

  bool get isVerified => state == 'VERIFIED';
  bool get isFailed => state == 'FAILED';
  bool get isUnknown => state == 'UNKNOWN';

  factory ProvisionCheckModel.fromJson(Map<String, dynamic> json) {
    return ProvisionCheckModel(
      key: json['key'] as String? ?? '',
      label: json['label'] as String? ?? '',
      state: json['state'] as String? ?? 'UNKNOWN',
      detail: json['detail'] as String? ?? '',
      required: json['required'] as bool? ?? true,
    );
  }

  Map<String, dynamic> toJson() => {
        'key': key,
        'label': label,
        'state': state,
        'detail': detail,
        'required': required,
      };
}

class ProvisionVerificationResultModel {
  final bool internetReachable;
  final bool wanConfigured;
  final bool defaultRouteActive;
  final bool hotspotOperational;
  final bool securityPoliciesVerified;
  final int pingPacketsReceived;
  final String overallStatus; // 'VERIFIED_READY' | 'PARTIALLY_VERIFIED' | 'VERIFICATION_FAILED'
  final String diagnosticsMessage;

  /// Per-setting verification results (empty when the producer did not report them).
  final List<ProvisionCheckModel> checks;

  /// INTERNET probe outcome (explicit external target only):
  /// 'VERIFIED' | 'FAILED' | 'UNKNOWN' — never assumed. `internetReachable`
  /// is true only when this is VERIFIED; a gateway ping never raises it.
  final String pingStatus;
  final String pingDetail;
  final int pingPacketsSent;

  /// GATEWAY probe outcome (first-hop reachability). Diagnostic only — it is
  /// reported separately and is never merged into `internetReachable`.
  final bool gatewayReachable;
  final String gatewayPingStatus;
  final String gatewayPingDetail;

  const ProvisionVerificationResultModel({
    required this.internetReachable,
    required this.wanConfigured,
    required this.defaultRouteActive,
    required this.hotspotOperational,
    this.securityPoliciesVerified = false,
    this.pingPacketsReceived = 0,
    required this.overallStatus,
    required this.diagnosticsMessage,
    this.checks = const [],
    this.pingStatus = 'UNKNOWN',
    this.pingDetail = '',
    this.pingPacketsSent = 0,
    this.gatewayReachable = false,
    this.gatewayPingStatus = 'UNKNOWN',
    this.gatewayPingDetail = '',
  });

  factory ProvisionVerificationResultModel.fromJson(Map<String, dynamic> json) {
    final checksRaw = json['checks'] as List<dynamic>? ?? const [];
    return ProvisionVerificationResultModel(
      internetReachable: json['internetReachable'] as bool? ?? false,
      wanConfigured: json['wanConfigured'] as bool? ?? false,
      defaultRouteActive: json['defaultRouteActive'] as bool? ?? false,
      hotspotOperational: json['hotspotOperational'] as bool? ?? false,
      // Never default an unproven security claim to true.
      securityPoliciesVerified: json['securityPoliciesVerified'] as bool? ?? false,
      pingPacketsReceived: json['pingPacketsReceived'] as int? ?? 0,
      overallStatus: json['overallStatus'] as String? ?? 'VERIFICATION_FAILED',
      diagnosticsMessage: json['diagnosticsMessage'] as String? ?? '',
      checks: checksRaw
          .map((e) => ProvisionCheckModel.fromJson(e as Map<String, dynamic>))
          .toList(),
      pingStatus: json['pingStatus'] as String? ?? 'UNKNOWN',
      pingDetail: json['pingDetail'] as String? ?? '',
      pingPacketsSent: json['pingPacketsSent'] as int? ?? 0,
      gatewayReachable: json['gatewayReachable'] as bool? ?? false,
      gatewayPingStatus: json['gatewayPingStatus'] as String? ?? 'UNKNOWN',
      gatewayPingDetail: json['gatewayPingDetail'] as String? ?? '',
    );
  }

  Map<String, dynamic> toJson() => {
    'internetReachable': internetReachable,
    'wanConfigured': wanConfigured,
    'defaultRouteActive': defaultRouteActive,
    'hotspotOperational': hotspotOperational,
    'securityPoliciesVerified': securityPoliciesVerified,
    'pingPacketsReceived': pingPacketsReceived,
    'overallStatus': overallStatus,
    'diagnosticsMessage': diagnosticsMessage,
    'checks': checks.map((c) => c.toJson()).toList(),
    'pingStatus': pingStatus,
    'pingDetail': pingDetail,
    'pingPacketsSent': pingPacketsSent,
    'gatewayReachable': gatewayReachable,
    'gatewayPingStatus': gatewayPingStatus,
    'gatewayPingDetail': gatewayPingDetail,
  };

  /// First check whose key starts with [keyPrefix] (exact match when [exact]).
  ProvisionCheckModel? findCheck(String keyPrefix, {bool exact = false}) {
    for (final c in checks) {
      if (exact ? c.key == keyPrefix : c.key.startsWith(keyPrefix)) return c;
    }
    return null;
  }
}

class ProvisionApplyResult {
  final bool success;
  final String deviceId;
  final String deviceName;
  final String? backupFilename;
  final List<ExecutedStageLogModel> executedStages;
  final String? failedStage;
  final String? failureReason;
  final String? recoveryInstructions;
  final ProvisionVerificationResultModel verification;

  /// EXECUTION outcome, kept strictly separate from the VERIFICATION outcome
  /// ([success] / [verification]). True only when the configuration commands
  /// themselves ran to completion — even if the final readiness proof is
  /// missing (e.g. no explicit internet test destination → ping UNKNOWN →
  /// PARTIALLY_VERIFIED). A verification-only gap is NEVER an execution
  /// failure; real command failures (PRE_BACKUP / stage errors) leave this
  /// false. The API stores COMPLETED for [executionCompleted] reports whose
  /// verification is PARTIALLY_VERIFIED, and FAILED otherwise.
  final bool executionCompleted;

  const ProvisionApplyResult({
    required this.success,
    required this.deviceId,
    required this.deviceName,
    this.backupFilename,
    required this.executedStages,
    this.failedStage,
    this.failureReason,
    this.recoveryInstructions,
    required this.verification,
    this.executionCompleted = false,
  });

  /// True ONLY when the configuration commands themselves did not complete.
  /// `success == false` with `executionCompleted == true` is a
  /// verification-only gap and must never abort the flow as an execution
  /// failure (the tri-state result screen and the backend sync stay intact).
  bool get isExecutionFailure => !success && !executionCompleted;

  factory ProvisionApplyResult.fromJson(Map<String, dynamic> json) {
    final stagesRaw = json['executedStages'] as List<dynamic>? ?? [];
    final verifRaw = json['verification'] as Map<String, dynamic>? ?? {};

    return ProvisionApplyResult(
      success: json['success'] as bool? ?? false,
      deviceId: json['deviceId'] as String? ?? '',
      deviceName: json['deviceName'] as String? ?? '',
      backupFilename: json['backupFilename'] as String?,
      executedStages: stagesRaw.map((e) => ExecutedStageLogModel.fromJson(e as Map<String, dynamic>)).toList(),
      failedStage: json['failedStage'] as String?,
      failureReason: json['failureReason'] as String?,
      recoveryInstructions: json['recoveryInstructions'] as String?,
      verification: ProvisionVerificationResultModel.fromJson(verifRaw),
      // Absent in legacy payloads → treated as a real execution failure,
      // which preserves the pre-split behaviour for old reports.
      executionCompleted: json['executionCompleted'] as bool? ?? false,
    );
  }

  Map<String, dynamic> toJson() => {
    'success': success,
    'executionCompleted': executionCompleted,
    'deviceId': deviceId,
    'deviceName': deviceName,
    if (backupFilename != null) 'backupFilename': backupFilename,
    'executedStages': executedStages.map((e) => e.toJson()).toList(),
    if (failedStage != null) 'failedStage': failedStage,
    if (failureReason != null) 'failureReason': failureReason,
    if (recoveryInstructions != null) 'recoveryInstructions': recoveryInstructions,
    'verification': verification.toJson(),
  };
}
