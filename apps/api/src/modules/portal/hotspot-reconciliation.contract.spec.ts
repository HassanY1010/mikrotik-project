// =============================================================================
// SMART LEGACY RECONCILIATION — SHARED TS<->Dart CONTRACT SUITE (AC-01..AC-35)
// =============================================================================
// Consumes the SAME fixture as the Flutter suite:
//   packages/shared-types/fixtures/hotspot-reconciliation.contract.json
//   (apps/mobile/test/hotspot_reconciliation_contract_test.dart)
//
// Both suites must produce IDENTICAL verdicts for every case; a divergence is
// a contract break, not a test-style difference. Everything here runs against
// pure in-memory rows — no router, no network, no database.
// =============================================================================

import { readFileSync } from 'fs';
import { join } from 'path';
import {
  SUDAFI_OWNERSHIP_MARKERS,
  classifyHotspotOwnership,
  isProvenOwnership,
  planHotspotReconciliation,
  resolveHotspotTarget,
  reconciliationAllowsPublish,
  type HotspotApprovalBinding,
  type HotspotOwnershipClass,
  type HotspotOwnershipFinding,
  type HotspotOwnershipResource,
  type ReconciliationPlan,
  type RouterAttributes,
} from '@mikrotik-saas/shared-types';

interface FixtureIdentity {
  tenantOk: boolean;
  deviceOk: boolean;
  routerIdentityOk: boolean;
}

interface FixtureOwnershipCase {
  id: string;
  title: string;
  resource: HotspotOwnershipResource;
  name: string;
  comment: string | null;
  evidence: Array<{ source: string; reference: string; detail: string }>;
  identity: FixtureIdentity;
  expect: { classification: HotspotOwnershipClass; confidence: string; proven: boolean };
}

interface FixtureResolverParams {
  profilesReadOk: boolean;
  serversReadOk: boolean;
  profiles: RouterAttributes[];
  servers: RouterAttributes[];
  requestedProfileName?: string;
  clientInterface?: string;
  preferredServerNames?: string[];
  autoReconcile?: boolean;
  ownershipByProfile?: Record<string, HotspotOwnershipClass>;
}

interface FixtureResolutionCase {
  id: string;
  title: string;
  params: FixtureResolverParams;
  expect: {
    ok: boolean;
    code?: string;
    candidateCount?: number;
    profileName?: string;
    selectionBasis?: string;
    ownershipNarrowed?: boolean;
    ownershipUncertain?: boolean;
    serverCount?: number;
  };
}

interface FixtureReconciliationCase {
  id: string;
  title: string;
  params: FixtureResolverParams;
  planInput: {
    desiredHtmlDirectory: string;
    htmlDirectoryApproved: boolean;
    profileOwnership: { name: string; classification: HotspotOwnershipClass; confidence: string };
    forbiddenRequests?: Array<{ path: string; reason: string }>;
    /** Server-side session identity the approval is validated against. */
    publishContext?: { routerIdentity: string; tenantId: string; deviceId: string };
    /** The context-bound approval under test (absent = no binding sent). */
    approvalBinding?: Record<string, string>;
  };
  expect: {
    action: string;
    reason: string;
    authorization: string;
    requiresUserSelection: boolean;
    updatePaths: string[];
    htmlDirectoryFrom: string | null;
    htmlDirectoryTo: string | null;
    /** 'MISSING' or the drifted field — present on binding-refusal cases. */
    approvalBindingMismatch?: string;
  };
}

interface ContractFixture {
  version: number;
  markers: Record<string, string>;
  allowedUpdatePaths: string[];
  forbiddenRouterCommands: string[];
  ownershipCases: FixtureOwnershipCase[];
  resolutionCases: FixtureResolutionCase[];
  reconciliationCases: FixtureReconciliationCase[];
}

const FIXTURE_PATH = join(
  __dirname,
  '..',
  '..',
  '..',
  '..',
  '..',
  'packages',
  'shared-types',
  'fixtures',
  'hotspot-reconciliation.contract.json',
);

const fixture: ContractFixture = JSON.parse(readFileSync(FIXTURE_PATH, 'utf8'));

function runResolver(params: FixtureResolverParams) {
  return resolveHotspotTarget({
    profilesReadOk: params.profilesReadOk,
    serversReadOk: params.serversReadOk,
    profiles: params.profiles,
    servers: params.servers,
    requestedProfileName: params.requestedProfileName?.trim() || null,
    clientInterface: params.clientInterface?.trim() || null,
    preferredServerNames: params.preferredServerNames ?? null,
    preferredInterfaces: null,
    ownershipByServer: null,
    ownershipByProfile: params.ownershipByProfile ?? null,
    autoReconcile: params.autoReconcile === true,
  });
}

function findingFromFixture(o: {
  name: string;
  classification: HotspotOwnershipClass;
  confidence: string;
}): HotspotOwnershipFinding {
  return {
    resource: 'HOTSPOT_SERVER_PROFILE',
    name: o.name,
    classification: o.classification,
    confidence: o.confidence as HotspotOwnershipFinding['confidence'],
    evidence: [],
    reason: 'fixture',
  };
}

function runPlan(c: FixtureReconciliationCase): ReconciliationPlan {
  const resolution = runResolver(c.params);
  return planHotspotReconciliation({
    resolution,
    profileOwnership: findingFromFixture(c.planInput.profileOwnership),
    serverOwnership: null,
    desiredHtmlDirectory: c.planInput.desiredHtmlDirectory,
    htmlDirectoryApproved: c.planInput.htmlDirectoryApproved === true,
    forbiddenRequests: c.planInput.forbiddenRequests ?? [],
    publishContext: c.planInput.publishContext ?? null,
    approvalBinding: (c.planInput.approvalBinding as never) ?? null,
  });
}

describe('Smart Legacy Reconciliation — shared TS contract (AC-01..AC-35)', () => {
  describe('AC-01..AC-07 — provenance / ownership classification', () => {
    for (const c of fixture.ownershipCases) {
      it(`${c.id}: ${c.title}`, () => {
        const finding = classifyHotspotOwnership({
          resource: c.resource,
          name: c.name,
          comment: c.comment,
          evidence: c.evidence as never,
          identity: c.identity,
        });

        expect(finding.classification).toBe(c.expect.classification);
        expect(finding.confidence).toBe(c.expect.confidence);
        expect(isProvenOwnership(finding.classification)).toBe(c.expect.proven);
        // A finding is never a bare boolean: it must explain itself in Arabic.
        expect(typeof finding.reason).toBe('string');
        expect(finding.reason.length).toBeGreaterThan(10);
        // Identity failure must never leak the evidence it refused to trust.
        if (!c.identity.tenantOk || !c.identity.deviceOk || !c.identity.routerIdentityOk) {
          expect(finding.evidence).toHaveLength(0);
        }
      });
    }

    it('AC-06 extra: name similarity alone can never be proven (no name branch exists)', () => {
      const byName = classifyHotspotOwnership({
        resource: 'HOTSPOT_SERVER_PROFILE',
        name: 'hsp-sudafi',
        comment: null,
        identity: { tenantOk: true, deviceOk: true, routerIdentityOk: true },
      });
      const otherName = classifyHotspotOwnership({
        resource: 'HOTSPOT_SERVER_PROFILE',
        name: 'totally-different-name',
        comment: null,
        identity: { tenantOk: true, deviceOk: true, routerIdentityOk: true },
      });
      expect(byName.classification).toBe('UNKNOWN');
      expect(otherName.classification).toBe('UNKNOWN');
    });

    it('AC-07 extra: markers are per-resource — a user-profile marker never proves a server profile', () => {
      expect(SUDAFI_OWNERSHIP_MARKERS.HOTSPOT_USER_PROFILE).not.toBe(
        SUDAFI_OWNERSHIP_MARKERS.HOTSPOT_SERVER_PROFILE,
      );
      const serverProfile = classifyHotspotOwnership({
        resource: 'HOTSPOT_SERVER_PROFILE',
        name: 'hsp-x',
        comment: SUDAFI_OWNERSHIP_MARKERS.HOTSPOT_USER_PROFILE,
        identity: { tenantOk: true, deviceOk: true, routerIdentityOk: true },
      });
      expect(serverProfile.classification).toBe('UNKNOWN');
    });
  });

  describe('AC-08..AC-17 — unified target resolution', () => {
    for (const c of fixture.resolutionCases) {
      it(`${c.id}: ${c.title}`, () => {
        const res = runResolver(c.params);

        expect(res.ok).toBe(c.expect.ok);
        if (!c.expect.ok) {
          expect((res as { code: string }).code).toBe(c.expect.code);
          if (c.expect.candidateCount !== undefined) {
            expect((res as { candidates?: unknown[] }).candidates ?? []).toHaveLength(
              c.expect.candidateCount,
            );
          }
          return;
        }

        const target = res as Extract<typeof res, { ok: true }>;
        expect(target.profileName).toBe(c.expect.profileName);
        expect(target.selectionBasis).toBe(c.expect.selectionBasis);
        expect(target.ownershipNarrowed).toBe(c.expect.ownershipNarrowed);
        expect(target.ownershipUncertain).toBe(c.expect.ownershipUncertain);
        expect(target.servers).toHaveLength(c.expect.serverCount ?? 1);
        // Never an arbitrary "first record": the resolved profile must really
        // be referenced by the returned servers.
        for (const s of target.servers) {
          expect((s['profile'] ?? '').trim()).toBe(target.profileName);
        }
      });
    }
  });

  describe('AC-18..AC-35 — reconciliation plan', () => {
    for (const c of fixture.reconciliationCases) {
      it(`${c.id}: ${c.title}`, () => {
        const plan = runPlan(c);

        expect(plan.action).toBe(c.expect.action);
        expect(plan.reason).toBe(c.expect.reason);
        expect(plan.authorization).toBe(c.expect.authorization);
        expect(plan.requiresUserSelection).toBe(c.expect.requiresUserSelection);
        expect(plan.updates.map((u) => u.path)).toEqual(c.expect.updatePaths);
        expect(plan.htmlDirectoryFrom).toBe(c.expect.htmlDirectoryFrom);
        expect(plan.htmlDirectoryTo).toBe(c.expect.htmlDirectoryTo);

        // Approval-binding refusals must name exactly what drifted.
        if (c.expect.approvalBindingMismatch !== undefined) {
          expect(plan.approvalBindingMismatch).toBe(c.expect.approvalBindingMismatch);
        }

        // Every stop on a RESOLVED target carries the authoritative binding
        // the client must echo back — that is what makes the approval
        // context-bound instead of a bare boolean.
        if (plan.action === 'REQUIRE_USER_SELECTION') {
          expect(plan.approvalBinding).not.toBeNull();
        }

        // Only html-directory / disabled may ever be updated.
        for (const u of plan.updates) {
          expect(fixture.allowedUpdatePaths).toContain(u.path);
        }

        // Anything that is not REUSE / UPDATE_OWNED / CREATE_NEW must stop the
        // publish — no silent write.
        if (plan.action === 'REQUIRE_USER_SELECTION' || plan.action === 'BLOCK_UNSAFE') {
          expect(reconciliationAllowsPublish(plan)).toBe(false);
          expect(plan.updates).toHaveLength(0);
        } else {
          expect(reconciliationAllowsPublish(plan)).toBe(true);
        }
      });
    }

    it('AC-21 extra: the plan echoes the authoritative approvalBinding for the live target', () => {
      const c = fixture.reconciliationCases.find((x) => x.id === 'AC-21');
      expect(c).toBeDefined();
      const plan = runPlan(c as FixtureReconciliationCase);
      expect(plan.approvalBinding).toEqual({
        routerIdentity: '192.168.88.1',
        tenantId: 'tenant-1',
        deviceId: 'device-1',
        serverId: '*s1',
        serverName: 'hs-a',
        profileName: 'hsp-a',
        profileId: '*1',
        currentHtmlDirectory: 'hotspot',
        desiredHtmlDirectory: 'hotspot-staging',
      });
      expect(plan.approvalBindingMismatch ?? null).toBeNull();
      expect(plan.authorization).toBe('EXPLICIT_APPROVAL');
    });

    it('AC-21 extra: router identity matches case-insensitively (hosts are names, not paths)', () => {
      const c = fixture.reconciliationCases.find((x) => x.id === 'AC-21') as FixtureReconciliationCase;
      const plan = planHotspotReconciliation({
        resolution: runResolver(c.params),
        profileOwnership: findingFromFixture(c.planInput.profileOwnership),
        serverOwnership: null,
        desiredHtmlDirectory: c.planInput.desiredHtmlDirectory,
        htmlDirectoryApproved: true,
        publishContext: { ...c.planInput.publishContext!, routerIdentity: 'Router.Office.Local' },
        approvalBinding: {
          ...c.planInput.approvalBinding!,
          routerIdentity: 'router.office.local',
        } as HotspotApprovalBinding,
      });
      expect(plan.action).toBe('UPDATE_OWNED');
      expect(plan.reason).toBe('HTML_DIRECTORY_UPDATE_ON_APPROVED_RESOURCE');
    });

    it('AC-20 extra: REQUIRE_USER_SELECTION carries an Arabic, renderable message', () => {
      const c = fixture.reconciliationCases.find((x) => x.id === 'AC-20');
      expect(c).toBeDefined();
      const plan = runPlan(c as FixtureReconciliationCase);
      expect(plan.message).toContain('استخدام المقترح');
      expect(plan.requiresUserSelection).toBe(true);
    });

    it('AC-22 extra: forbidden field requests are reported, never executed', () => {
      const c = fixture.reconciliationCases.find((x) => x.id === 'AC-22');
      const plan = runPlan(c as FixtureReconciliationCase);
      expect(plan.action).toBe('BLOCK_UNSAFE');
      expect(plan.reason).toBe('FORBIDDEN_FIELD_REQUEST');
      expect(plan.message).toContain('interface');
      expect(plan.updates).toHaveLength(0);
    });
  });

  describe('AC-24 — command policy: no destructive RouterOS command, narrow updates only', () => {
    it('the reconciler never produces a forbidden command or a forbidden update path', () => {
      const forbidden = fixture.forbiddenRouterCommands;
      expect(forbidden.length).toBeGreaterThan(0);

      for (const c of fixture.reconciliationCases) {
        const plan = runPlan(c);

        for (const u of plan.updates) {
          expect(fixture.allowedUpdatePaths).toContain(u.path);
          expect(forbidden).not.toContain(u.path);
        }

        // Belt & braces: no update path may look like a removal/creation of a
        // Hotspot resource, an interface, or any DHCP/IP/routing object.
        for (const u of plan.updates) {
          expect(u.path).not.toMatch(/remove|add|delete|reset|reboot/i);
          expect(u.path).toMatch(/^(html-directory|disabled)$/);
        }
      }
    });

    it('the Portal publish path never writes interface / profile / address-pool / dns-name', () => {
      const sensitive = [
        'interface',
        'profile',
        'address-pool',
        'hotspot-address',
        'dns-name',
        'mac-cookie',
        'use-radius',
      ];
      for (const c of fixture.reconciliationCases) {
        const plan = runPlan(c);
        for (const u of plan.updates) {
          expect(sensitive).not.toContain(u.path);
        }
      }
    });
  });

  describe('AC-25 — TS side of the parity contract', () => {
    it('fixture is version 1 and covers AC-01..AC-35', () => {
      expect(fixture.version).toBe(1);
      const ids = [
        ...fixture.ownershipCases.map((c) => c.id),
        ...fixture.resolutionCases.map((c) => c.id),
        ...fixture.reconciliationCases.map((c) => c.id),
        'AC-24',
        'AC-25',
      ];
      for (let i = 1; i <= 35; i++) {
        expect(ids).toContain(`AC-${String(i).padStart(2, '0')}`);
      }
    });

    it('markers match the shared source of truth', () => {
      expect(fixture.markers.HOTSPOT_SERVER).toBe(SUDAFI_OWNERSHIP_MARKERS.HOTSPOT_SERVER);
      expect(fixture.markers.HOTSPOT_SERVER_PROFILE).toBe(
        SUDAFI_OWNERSHIP_MARKERS.HOTSPOT_SERVER_PROFILE,
      );
      expect(fixture.markers.HOTSPOT_USER_PROFILE).toBe(
        SUDAFI_OWNERSHIP_MARKERS.HOTSPOT_USER_PROFILE,
      );
    });

    it('emits a stable verdict table that the Dart suite must reproduce exactly', () => {
      const table: Record<string, string> = {};
      for (const c of fixture.ownershipCases) {
        const f = classifyHotspotOwnership({
          resource: c.resource,
          name: c.name,
          comment: c.comment,
          evidence: c.evidence as never,
          identity: c.identity,
        });
        table[c.id] = `${f.classification}/${f.confidence}/${isProvenOwnership(f.classification)}`;
      }
      for (const c of fixture.resolutionCases) {
        const r = runResolver(c.params);
        table[c.id] = r.ok
          ? `OK/${r.profileName}/${r.selectionBasis}/${r.ownershipNarrowed}/${r.ownershipUncertain}`
          : `FAIL/${r.code}`;
      }
      for (const c of fixture.reconciliationCases) {
        const p = runPlan(c);
        table[c.id] = `${p.action}/${p.reason}/${p.authorization}/${p.requiresUserSelection}/${p.updates
          .map((u) => u.path)
          .join('|')}`;
      }

      // Snapshot-free stable assertion: every case must be present and
      // non-empty. The Dart suite asserts the SAME strings, which is what
      // makes this a parity check rather than a tautology.
      expect(Object.keys(table)).toHaveLength(
        fixture.ownershipCases.length +
          fixture.resolutionCases.length +
          fixture.reconciliationCases.length,
      );
      for (const [key, value] of Object.entries(table)) {
        expect(value.length).toBeGreaterThan(0);
        expect(key).toMatch(/^AC-\d{2}$/);
      }
      // AC-20 is the headline behaviour: stopped, no write.
      expect(table['AC-20']).toBe(
        'REQUIRE_USER_SELECTION/UNKNOWN_OWNERSHIP_HTML_DIRECTORY_CHANGE/NONE/true/',
      );
      expect(table['AC-19']).toBe(
        'UPDATE_OWNED/HTML_DIRECTORY_UPDATE_ON_PROVEN_RESOURCE/PROVEN_OWNERSHIP/false/html-directory',
      );
      expect(table['AC-23']).toBe('BLOCK_UNSAFE/NO_HOTSPOT_SERVER/NONE/false/');
      expect(table['AC-01']).toBe('APP_CANONICAL/HIGH/true');
      expect(table['AC-06']).toBe('UNKNOWN/NONE/false');
      expect(table['AC-08']).toBe('FAIL/ROUTER_READ_FAILED');
      expect(table['AC-13']).toBe('FAIL/AMBIGUOUS_SERVER');
      expect(table['AC-16']).toBe('OK/hsp-sudafi/ownership/true/false');
      expect(table['AC-17']).toBe('FAIL/AMBIGUOUS_SERVER');
    });
  });
});
