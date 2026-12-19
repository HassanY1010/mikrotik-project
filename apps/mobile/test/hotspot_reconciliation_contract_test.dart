// =============================================================================
// SMART LEGACY RECONCILIATION — DART SIDE OF THE SHARED CONTRACT (AC-01..AC-35)
// =============================================================================
// Consumes the SAME fixture as the TS suite:
//   packages/shared-types/fixtures/hotspot-reconciliation.contract.json
//   (apps/api/src/modules/portal/hotspot-reconciliation.contract.spec.ts)
//
// Both suites must produce IDENTICAL verdicts for every case; a divergence is
// a contract break, not a test-style difference. Everything here runs against
// pure in-memory rows — no router, no network, no database, no file writes
// outside this read-only fixture.
// =============================================================================

import 'dart:convert';
import 'dart:io';

import 'package:flutter_test/flutter_test.dart';
import 'package:mobile/core/services/hotspot_ownership.dart';
import 'package:mobile/core/services/hotspot_reconciliation.dart';
import 'package:mobile/core/services/hotspot_target_resolution.dart';

/// Walks up from the working directory (the Flutter package root when running
/// `flutter test`) until the shared fixture is found, so the test does not
/// depend on a hard-coded absolute path.
File _loadFixtureFile() {
  var dir = Directory.current;
  for (var i = 0; i < 10; i++) {
    final candidate = File(
      '${dir.path}${Platform.pathSeparator}packages${Platform.pathSeparator}'
      'shared-types${Platform.pathSeparator}fixtures${Platform.pathSeparator}'
      'hotspot-reconciliation.contract.json',
    );
    if (candidate.existsSync()) return candidate;
    final parent = dir.parent;
    if (parent.path == dir.path) break;
    dir = parent;
  }
  throw StateError(
    'contract fixture not found starting from ${Directory.current.path}',
  );
}

RouterAttributes _attrs(Map<String, dynamic> row) =>
    row.map((key, value) => MapEntry(key, value?.toString()));

List<RouterAttributes> _rows(dynamic list) =>
    (list as List).map((e) => _attrs(e as Map<String, dynamic>)).toList();

Map<String, String> _stringMap(dynamic value) => (value as Map).map(
      (key, val) => MapEntry(key as String, val as String),
    );

HotspotResolutionResult _runResolver(Map<String, dynamic> params) =>
    resolveHotspotTarget(
      profilesReadOk: params['profilesReadOk'] as bool,
      serversReadOk: params['serversReadOk'] as bool,
      profiles: _rows(params['profiles']),
      servers: _rows(params['servers']),
      requestedProfileName: params['requestedProfileName'] as String?,
      clientInterface: params['clientInterface'] as String?,
      preferredServerNames:
          (params['preferredServerNames'] as List?)?.cast<String>(),
      preferredInterfaces: (params['preferredInterfaces'] as List?)?.cast<String>(),
      ownershipByProfile: params['ownershipByProfile'] == null
          ? null
          : _stringMap(params['ownershipByProfile']),
      autoReconcile: params['autoReconcile'] as bool? ?? false,
    );

HotspotOwnershipFinding _ownershipFromFixture(Map<String, dynamic> input) =>
    HotspotOwnershipFinding(
      resource: HotspotOwnershipResource.hotspotServerProfile,
      name: input['name'] as String,
      classification: input['classification'] as String,
      confidence: input['confidence'] as String,
      evidence: const [],
      reason: 'fixture',
    );

ReconciliationPlan _runPlan(Map<String, dynamic> testCase) {
  final planInput = testCase['planInput'] as Map<String, dynamic>;
  final forbidden = (planInput['forbiddenRequests'] as List? ?? const [])
      .map(
        (raw) => ReconciliationForbiddenRequest(
          path: (raw as Map<String, dynamic>)['path'] as String,
          reason: raw['reason'] as String? ?? '',
        ),
      )
      .toList();

  return planHotspotReconciliation(
    resolution: _runResolver(testCase['params'] as Map<String, dynamic>),
    profileOwnership: _ownershipFromFixture(
      planInput['profileOwnership'] as Map<String, dynamic>,
    ),
    desiredHtmlDirectory: planInput['desiredHtmlDirectory'] as String?,
    htmlDirectoryApproved: planInput['htmlDirectoryApproved'] as bool? ?? false,
    forbiddenRequests: forbidden,
    // APPROVAL BINDING: server-side session identity + the context-bound
    // approval under test (absent = no binding sent → APPROVAL_BINDING_MISSING).
    publishContext: planInput['publishContext'] == null
        ? null
        : HotspotPublishContext.fromJson(
            planInput['publishContext'] as Map<String, dynamic>,
          ),
    approvalBinding: planInput['approvalBinding'] == null
        ? null
        : HotspotApprovalBinding.fromJson(
            planInput['approvalBinding'] as Map<String, dynamic>,
          ),
  );
}

HotspotOwnershipFinding _classifyCase(Map<String, dynamic> c) {
  final identity = c['identity'] as Map<String, dynamic>;
  return classifyHotspotOwnership(
    resource: c['resource'] as String,
    name: c['name'] as String,
    comment: c['comment'] as String?,
    evidence: (c['evidence'] as List? ?? const [])
        .map(
          (raw) => HotspotOwnershipEvidence(
            source: (raw as Map<String, dynamic>)['source'] as String,
            reference: raw['reference'] as String,
            detail: raw['detail'] as String,
          ),
        )
        .toList(),
    identity: HotspotOwnershipIdentity(
      tenantOk: identity['tenantOk'] as bool,
      deviceOk: identity['deviceOk'] as bool,
      routerIdentityOk: identity['routerIdentityOk'] as bool,
    ),
  );
}

void main() {
  final fixture =
      jsonDecode(_loadFixtureFile().readAsStringSync()) as Map<String, dynamic>;
  final ownershipCases =
      (fixture['ownershipCases'] as List).cast<Map<String, dynamic>>();
  final resolutionCases =
      (fixture['resolutionCases'] as List).cast<Map<String, dynamic>>();
  final reconciliationCases =
      (fixture['reconciliationCases'] as List).cast<Map<String, dynamic>>();
  final allowedUpdatePaths =
      (fixture['allowedUpdatePaths'] as List).cast<String>();
  final forbiddenRouterCommands =
      (fixture['forbiddenRouterCommands'] as List).cast<String>();

  group('Smart Legacy Reconciliation — Dart contract (AC-01..AC-35)', () {
    group('AC-01..AC-07 — provenance / ownership classification', () {
      for (final c in ownershipCases) {
        test('${c['id']}: ${c['title']}', () {
          final finding = _classifyCase(c);
          final expectMap = c['expect'] as Map<String, dynamic>;

          expect(finding.classification, expectMap['classification']);
          expect(finding.confidence, expectMap['confidence']);
          expect(
            isProvenOwnership(finding.classification),
            expectMap['proven'],
          );
          // A finding is never a bare boolean: it must explain itself in Arabic.
          expect(finding.reason.length, greaterThan(10));

          final identity = c['identity'] as Map<String, dynamic>;
          final identityBroken = identity['tenantOk'] != true ||
              identity['deviceOk'] != true ||
              identity['routerIdentityOk'] != true;
          if (identityBroken) {
            expect(finding.evidence, isEmpty,
                reason: 'a broken identity binding must leak no evidence');
          }
        });
      }

      test('AC-06 extra: name similarity alone can never be proven', () {
        final byName = classifyHotspotOwnership(
          resource: HotspotOwnershipResource.hotspotServerProfile,
          name: 'hsp-sudafi',
          identity: const HotspotOwnershipIdentity(
            tenantOk: true,
            deviceOk: true,
            routerIdentityOk: true,
          ),
        );
        final otherName = classifyHotspotOwnership(
          resource: HotspotOwnershipResource.hotspotServerProfile,
          name: 'totally-different-name',
          identity: const HotspotOwnershipIdentity(
            tenantOk: true,
            deviceOk: true,
            routerIdentityOk: true,
          ),
        );
        expect(byName.classification, HotspotOwnershipClass.unknown);
        expect(otherName.classification, HotspotOwnershipClass.unknown);
      });

      test('AC-07 extra: markers are per-resource — never conflated', () {
        expect(
          sudafiOwnershipMarkers[HotspotOwnershipResource.hotspotUserProfile],
          isNot(sudafiOwnershipMarkers[HotspotOwnershipResource.hotspotServerProfile]),
        );
        final serverProfile = classifyHotspotOwnership(
          resource: HotspotOwnershipResource.hotspotServerProfile,
          name: 'hsp-x',
          comment:
              sudafiOwnershipMarkers[HotspotOwnershipResource.hotspotUserProfile],
          identity: const HotspotOwnershipIdentity(
            tenantOk: true,
            deviceOk: true,
            routerIdentityOk: true,
          ),
        );
        expect(serverProfile.classification, HotspotOwnershipClass.unknown);
      });
    });

    group('AC-08..AC-17 — unified target resolution', () {
      for (final c in resolutionCases) {
        test('${c['id']}: ${c['title']}', () {
          final result = _runResolver(c['params'] as Map<String, dynamic>);
          final expectMap = c['expect'] as Map<String, dynamic>;

          expect(result.ok, expectMap['ok']);
          if (!result.ok) {
            expect(result.failure!.code, expectMap['code']);
            if (expectMap['candidateCount'] != null) {
              expect(
                result.failure!.candidates,
                hasLength(expectMap['candidateCount'] as int),
              );
            }
            return;
          }

          final target = result.target!;
          expect(target.profileName, expectMap['profileName']);
          expect(target.selectionBasis, expectMap['selectionBasis']);
          expect(target.ownershipNarrowed, expectMap['ownershipNarrowed']);
          expect(target.ownershipUncertain, expectMap['ownershipUncertain']);
          expect(target.servers, hasLength(expectMap['serverCount'] ?? 1));
          // Never an arbitrary "first record": the resolved profile must
          // really be referenced by every returned server.
          for (final s in target.servers) {
            expect((s['profile'] ?? '').trim(), target.profileName);
          }
        });
      }
    });

    group('AC-18..AC-35 — reconciliation plan', () {
      for (final c in reconciliationCases) {
        test('${c['id']}: ${c['title']}', () {
          final plan = _runPlan(c);
          final expectMap = c['expect'] as Map<String, dynamic>;

          expect(plan.action, expectMap['action']);
          expect(plan.reason, expectMap['reason']);
          expect(plan.authorization, expectMap['authorization']);
          expect(plan.requiresUserSelection, expectMap['requiresUserSelection']);
          expect(
            plan.updates.map((u) => u.path).toList(),
            (expectMap['updatePaths'] as List).cast<String>(),
          );
          expect(plan.htmlDirectoryFrom, expectMap['htmlDirectoryFrom']);
          expect(plan.htmlDirectoryTo, expectMap['htmlDirectoryTo']);

          // Approval-binding refusals must name exactly what drifted.
          if (expectMap.containsKey('approvalBindingMismatch')) {
            expect(plan.approvalBindingMismatch,
                expectMap['approvalBindingMismatch']);
          }

          // Every stop on a RESOLVED target carries the authoritative binding
          // the client must echo back — that is what makes the approval
          // context-bound instead of a bare boolean.
          if (plan.action == ReconciliationAction.requireUserSelection) {
            expect(plan.approvalBinding, isNotNull);
          }

          for (final u in plan.updates) {
            expect(allowedUpdatePaths, contains(u.path));
          }

          if (plan.action == ReconciliationAction.requireUserSelection ||
              plan.action == ReconciliationAction.blockUnsafe) {
            expect(reconciliationAllowsPublish(plan), isFalse);
            expect(plan.updates, isEmpty);
          } else {
            expect(reconciliationAllowsPublish(plan), isTrue);
          }
        });
      }

      test('AC-20 extra: REQUIRE_USER_SELECTION carries an Arabic message', () {
        final c = reconciliationCases.firstWhere((x) => x['id'] == 'AC-20');
        final plan = _runPlan(c);
        expect(plan.message, contains('استخدام المقترح'));
        expect(plan.requiresUserSelection, isTrue);
      });

      test('AC-22 extra: forbidden field requests are reported, never executed',
          () {
        final c = reconciliationCases.firstWhere((x) => x['id'] == 'AC-22');
        final plan = _runPlan(c);
        expect(plan.action, ReconciliationAction.blockUnsafe);
        expect(plan.reason, 'FORBIDDEN_FIELD_REQUEST');
        expect(plan.message, contains('interface'));
        expect(plan.updates, isEmpty);
      });

      test(
          'AC-21 extra: the plan echoes the authoritative approvalBinding for '
          'the live target', () {
        final c = reconciliationCases.firstWhere((x) => x['id'] == 'AC-21');
        final plan = _runPlan(c);
        expect(plan.approvalBinding, isNotNull);
        expect(plan.approvalBinding!.toJson(), {
          'routerIdentity': '192.168.88.1',
          'tenantId': 'tenant-1',
          'deviceId': 'device-1',
          'serverId': '*s1',
          'serverName': 'hs-a',
          'profileName': 'hsp-a',
          'profileId': '*1',
          'currentHtmlDirectory': 'hotspot',
          'desiredHtmlDirectory': 'hotspot-staging',
        });
        expect(plan.approvalBindingMismatch, isNull);
        expect(plan.authorization, ReconciliationAuthorization.explicitApproval);
      });

      test(
          'AC-21 extra: router identity matches case-insensitively (hosts are '
          'names, not paths)', () {
        final c = reconciliationCases.firstWhere((x) => x['id'] == 'AC-21');
        final planInput = Map<String, dynamic>.from(c['planInput'] as Map);
        final plan = planHotspotReconciliation(
          resolution: _runResolver(c['params'] as Map<String, dynamic>),
          profileOwnership: _ownershipFromFixture(
            planInput['profileOwnership'] as Map<String, dynamic>,
          ),
          desiredHtmlDirectory: planInput['desiredHtmlDirectory'] as String?,
          htmlDirectoryApproved: true,
          publishContext: HotspotPublishContext.fromJson({
            ...planInput['publishContext'] as Map<String, dynamic>,
            'routerIdentity': 'Router.Office.Local',
          }),
          approvalBinding: HotspotApprovalBinding.fromJson({
            ...planInput['approvalBinding'] as Map<String, dynamic>,
            'routerIdentity': 'router.office.local',
          }),
        );
        expect(plan.action, ReconciliationAction.updateOwned);
        expect(plan.reason, 'HTML_DIRECTORY_UPDATE_ON_APPROVED_RESOURCE');
      });
    });

    group('AC-24 — command policy: narrow updates only, no destruction', () {
      test('no forbidden command or forbidden update path is ever produced', () {
        expect(forbiddenRouterCommands, isNotEmpty);
        for (final c in reconciliationCases) {
          final plan = _runPlan(c);
          for (final u in plan.updates) {
            expect(allowedUpdatePaths, contains(u.path));
            expect(forbiddenRouterCommands, isNot(contains(u.path)));
            expect(RegExp(r'remove|add|delete|reset|reboot', caseSensitive: false)
                .hasMatch(u.path), isFalse);
            expect(RegExp(r'^(html-directory|disabled)$').hasMatch(u.path),
                isTrue);
          }
        }
      });

      test('the Portal path never writes interface / pool / dns-name', () {
        const sensitive = [
          'interface',
          'profile',
          'address-pool',
          'hotspot-address',
          'dns-name',
          'mac-cookie',
          'use-radius',
        ];
        for (final c in reconciliationCases) {
          final plan = _runPlan(c);
          for (final u in plan.updates) {
            expect(sensitive, isNot(contains(u.path)));
          }
        }
      });
    });

    group('AC-25 — Dart side of the parity contract', () {
      test('fixture is version 1 and covers AC-01..AC-35', () {
        expect(fixture['version'], 1);
        final ids = <String>[
          ...ownershipCases.map((c) => c['id'] as String),
          ...resolutionCases.map((c) => c['id'] as String),
          ...reconciliationCases.map((c) => c['id'] as String),
          'AC-24',
          'AC-25',
        ];
        for (var i = 1; i <= 35; i++) {
          expect(ids, contains('AC-${i.toString().padLeft(2, '0')}'));
        }
      });

      test('markers match the shared source of truth', () {
        final markers = fixture['markers'] as Map<String, dynamic>;
        expect(markers['HOTSPOT_SERVER'],
            sudafiOwnershipMarkers[HotspotOwnershipResource.hotspotServer]);
        expect(markers['HOTSPOT_SERVER_PROFILE'],
            sudafiOwnershipMarkers[HotspotOwnershipResource.hotspotServerProfile]);
        expect(markers['HOTSPOT_USER_PROFILE'],
            sudafiOwnershipMarkers[HotspotOwnershipResource.hotspotUserProfile]);
      });

      test('reproduces the EXACT verdict table the TS suite asserts', () {
        final table = <String, String>{};

        for (final c in ownershipCases) {
          final f = _classifyCase(c);
          table[c['id'] as String] =
              '${f.classification}/${f.confidence}/${isProvenOwnership(f.classification)}';
        }
        for (final c in resolutionCases) {
          final r = _runResolver(c['params'] as Map<String, dynamic>);
          table[c['id'] as String] = r.ok
              ? 'OK/${r.target!.profileName}/${r.target!.selectionBasis}/'
                  '${r.target!.ownershipNarrowed}/${r.target!.ownershipUncertain}'
              : 'FAIL/${r.failure!.code}';
        }
        for (final c in reconciliationCases) {
          final p = _runPlan(c);
          table[c['id'] as String] =
              '${p.action}/${p.reason}/${p.authorization}/'
              '${p.requiresUserSelection}/'
              '${p.updates.map((u) => u.path).join('|')}';
        }

        expect(
          table.length,
          ownershipCases.length +
              resolutionCases.length +
              reconciliationCases.length,
        );
        // The SAME literal strings asserted by
        // apps/api/src/modules/portal/hotspot-reconciliation.contract.spec.ts
        expect(table['AC-01'], 'APP_CANONICAL/HIGH/true');
        expect(table['AC-06'], 'UNKNOWN/NONE/false');
        expect(table['AC-08'], 'FAIL/ROUTER_READ_FAILED');
        expect(table['AC-13'], 'FAIL/AMBIGUOUS_SERVER');
        expect(table['AC-16'], 'OK/hsp-sudafi/ownership/true/false');
        expect(table['AC-17'], 'FAIL/AMBIGUOUS_SERVER');
        expect(table['AC-19'],
            'UPDATE_OWNED/HTML_DIRECTORY_UPDATE_ON_PROVEN_RESOURCE/PROVEN_OWNERSHIP/false/html-directory');
        expect(table['AC-20'],
            'REQUIRE_USER_SELECTION/UNKNOWN_OWNERSHIP_HTML_DIRECTORY_CHANGE/NONE/true/');
        expect(table['AC-23'], 'BLOCK_UNSAFE/NO_HOTSPOT_SERVER/NONE/false/');
      });
    });
  });
}
