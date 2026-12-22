import {
  contractFor,
  hasContract,
  listResourceContracts,
  lintRouterosCliCommand,
  lintRouterosWords,
  splitAttributeWord,
  splitRouterosCliCommand,
  type RouterosCompatibilityEvidenceLevel,
} from '@mikrotik-saas/shared-types';
import { STRICT_ROUTEROS_VERSION_DIFFERENCES } from '../../testing/strict-routeros-simulator';

/**
 * CONTRACT UNIT TESTS — `packages/shared-types/src/routeros-resource-contract.ts`.
 *
 * The 2026-12-21 `unknown parameter comment` incident happened because NOTHING
 * in the system knew which parameters a RouterOS resource accepts. These tests
 * pin the knowledge itself: evidence labels, per-resource/per-operation
 * declarations, tokenizer parity with both executors, and the lint guarantees
 * (strip only proven-rejected metadata, never business configuration, never
 * silently).
 */
describe('RouterOS resource parameter contract', () => {
  const EVIDENCE_LEVELS: RouterosCompatibilityEvidenceLevel[] = [
    'FIELD_REJECTED',
    'FIELD_ACCEPTED',
    'PROJECT_EVIDENCE',
    'UNVERIFIED',
  ];

  describe('evidence discipline', () => {
    it('every registered contract carries an explicit, known evidence level with a ref and a note', () => {
      const contracts = listResourceContracts();
      expect(contracts.length).toBeGreaterThan(0);
      for (const c of contracts) {
        expect(EVIDENCE_LEVELS).toContain(c.evidence.level);
        expect(c.evidence.ref.length).toBeGreaterThan(0);
        expect(c.evidence.note.length).toBeGreaterThan(0);
        // A registered entry exists BECAUSE evidence exists — silence is never
        // registered as a claim.
        expect(c.evidence.level).not.toBe('UNVERIFIED');
        expect(c.path.length).toBeGreaterThan(0);
        expect(c.resource.length).toBeGreaterThan(0);
        expect(['add', 'set']).toContain(c.operation);
        // Path suffix and declared operation must agree.
        expect(c.path.endsWith(`/${c.operation}`)).toBe(true);
      }
    });

    it('the incident path is registered FIELD_REJECTED — the customer router named the parameter', () => {
      const c = contractFor('/ip/hotspot/profile/add');
      expect(c.ownershipComment).toBe('UNSUPPORTED');
      expect(c.evidence.level).toBe('FIELD_REJECTED');
      expect(c.evidence.ref).toContain('incident-2026-12-21');
      expect(c.requiredParams).toEqual(
        expect.arrayContaining(['name', 'hotspot-address', 'dns-name', 'html-directory', 'login-by', 'use-radius']),
      );
    });

    it('/ip/hotspot/add and /ip/hotspot/user/profile/add are UNSUPPORTED on THEIR OWN project evidence (4f81a6b), not by copying the profile decision', () => {
      const server = contractFor('/ip/hotspot/add');
      expect(server.ownershipComment).toBe('UNSUPPORTED');
      expect(server.evidence.level).toBe('PROJECT_EVIDENCE');
      expect(server.evidence.ref).toContain('4f81a6b');

      const userProfile = contractFor('/ip/hotspot/user/profile/add');
      expect(userProfile.ownershipComment).toBe('UNSUPPORTED');
      expect(userProfile.evidence.level).toBe('PROJECT_EVIDENCE');
      expect(userProfile.evidence.ref).toContain('4f81a6b');

      // Different resources, independently declared — the profile's
      // FIELD_REJECTED evidence is NOT claimed for them.
      expect(server.evidence.ref).not.toContain('incident-2026-12-21');
      expect(userProfile.evidence.ref).not.toContain('incident-2026-12-21');
    });

    it('resources observed ACCEPTING comment on the customer router are SUPPORTED with stage-level field evidence', () => {
      for (const path of [
        '/interface/bridge/add',
        '/ip/address/add',
        '/interface/bridge/port/add',
        '/ip/firewall/nat/add',
        '/ip/pool/add',
        '/ip/dhcp-server/add',
        '/ip/dhcp-server/network/add',
      ]) {
        const c = contractFor(path);
        expect(c.ownershipComment).toBe('SUPPORTED');
        expect(c.evidence.level).toBe('FIELD_ACCEPTED');
        expect(c.evidence.ref).toContain('client-stage-2026-12-21');
      }
    });

    it('an unknown path resolves to UNVERIFIED — never to SUPPORTED and never to UNSUPPORTED', () => {
      const c = contractFor('/ppp/secret/add');
      expect(hasContract('/ppp/secret/add')).toBe(false);
      expect(c.ownershipComment).toBe('UNVERIFIED');
      expect(c.evidence.level).toBe('UNVERIFIED');
      expect(c.requiredParams).toEqual([]);
      // The fallback must not pretend to be a real entry.
      expect(c.path).toBe('/ppp/secret/add');
      expect(c.resource).toBe('unknown');
    });

    it('no version (v6/v7) capability difference is declared anywhere — nothing is guessed', () => {
      for (const c of listResourceContracts()) {
        expect(c.versionEvidence).toBeUndefined();
      }
      // The strict simulator's version-difference table must stay empty until
      // real evidence lands; an entry here would be a capability guess.
      expect(STRICT_ROUTEROS_VERSION_DIFFERENCES.v6).toEqual({});
      expect(STRICT_ROUTEROS_VERSION_DIFFERENCES.v7).toEqual({});
    });

    it('a `set` contract never demands creation-only parameters (set is partial by design)', () => {
      const profileSet = contractFor('/ip/hotspot/profile/set');
      expect(profileSet.requiredParams).toEqual([]);
      const hotspotSet = contractFor('/ip/hotspot/set');
      expect(hotspotSet.requiredParams).toEqual([]);
    });
  });

  describe('tokenizer parity with both executors (api commandStringToWords / dart parseCliToBinaryWords)', () => {
    it('reassembles a bare multi-word value into ONE attribute word', () => {
      const parsed = splitRouterosCliCommand(
        '/interface/bridge/add =name=bridge-hotspot =comment=SudaFi Hotspot Bridge',
      );
      expect(parsed.path).toBe('/interface/bridge/add');
      expect(parsed.words).toEqual([
        '/interface/bridge/add',
        '=name=bridge-hotspot',
        '=comment=SudaFi Hotspot Bridge',
      ]);
    });

    it('keeps quoted values intact and does not stitch across them', () => {
      const parsed = splitRouterosCliCommand('/ip/hotspot/profile/add =name="my profile" =dns-name=x.y');
      expect(parsed.words).toEqual([
        '/ip/hotspot/profile/add',
        '=name=my profile',
        '=dns-name=x.y',
      ]);
    });

    it('splitAttributeWord splits on the FIRST = so values may contain =', () => {
      expect(splitAttributeWord('=new-ttl=set:1')).toEqual({ key: 'new-ttl', value: 'set:1' });
      expect(splitAttributeWord('=comment=a=b=c')).toEqual({ key: 'comment', value: 'a=b=c' });
      expect(splitAttributeWord('not-an-attr')).toBeNull();
      expect(splitAttributeWord('=flag')).toEqual({ key: 'flag', value: '' });
    });
  });

  describe('lint — the single enforcement point', () => {
    it('strips =comment= from the incident path, keeps EVERY business parameter, and cites the evidence', () => {
      const result = lintRouterosCliCommand(
        '/ip/hotspot/profile/add =name=hsp1 =hotspot-address=10.5.50.1 =dns-name=x.y ' +
          '=html-directory=hotspot =login-by=http-chap =use-radius=no =comment=SudaFi-Profile',
      );
      expect(result.changed).toBe(true);
      expect(result.cli).not.toContain('=comment=');
      expect(result.removedOwnershipMarkers).toHaveLength(1);
      expect(result.removedOwnershipMarkers[0].support).toBe('UNSUPPORTED');
      expect(result.removedOwnershipMarkers[0].evidence.level).toBe('FIELD_REJECTED');
      expect(result.removedOwnershipMarkers[0].reason).toContain('incident-2026-12-21');
      // Business configuration survives metadata removal — completely.
      for (const p of ['=name=hsp1', '=hotspot-address=10.5.50.1', '=dns-name=x.y', '=html-directory=hotspot', '=login-by=http-chap', '=use-radius=no']) {
        expect(result.cli).toContain(p);
      }
      expect(result.missingRequiredParams).toEqual([]);
    });

    it('does NOT strip =comment= from resources proven to accept it (no blanket removal)', () => {
      const result = lintRouterosCliCommand(
        '/interface/bridge/add =name=bridge-hotspot =comment=SudaFi Hotspot Bridge',
      );
      expect(result.changed).toBe(false);
      expect(result.removedOwnershipMarkers).toEqual([]);
      expect(result.cli).toContain('=comment=SudaFi Hotspot Bridge');
      expect(result.missingRequiredParams).toEqual([]);
    });

    it('does NOT strip =comment= from an UNVERIFIED path — it reports it instead of guessing', () => {
      const result = lintRouterosCliCommand("/ppp/secret/add =name=sub1 =comment=SudaFi Sub");
      // No evidence → no removal (removal without evidence would be a guess
      // in the opposite direction), but the claim is surfaced as unverified.
      expect(result.changed).toBe(false);
      expect(result.cli).toContain('=comment=SudaFi Sub');
      expect(result.unverifiedParams).toContain('comment=SudaFi Sub');
      expect(result.removedOwnershipMarkers).toEqual([]);
    });

    it('reports a MISSING required creation parameter instead of silently forwarding a hollow add', () => {
      const result = lintRouterosCliCommand('/ip/hotspot/profile/add =name=hsp1 =dns-name=x.y');
      expect(result.changed).toBe(false); // nothing removed…
      expect(result.missingRequiredParams).toEqual(
        expect.arrayContaining(['hotspot-address', 'html-directory', 'login-by', 'use-radius']),
      );
      // …and the required parameters are never invented either.
      expect(result.missingRequiredParams).toContain('hotspot-address');
      expect(result.cli).toContain('=name=hsp1');
    });

    it('a partial `set` is legal: omitting html-directory/login-by is not a missing-required violation', () => {
      const result = lintRouterosCliCommand(
        '/ip/hotspot/profile/set =name=hsp1 =hotspot-address=10.5.50.1 =dns-name=x.y',
      );
      expect(result.missingRequiredParams).toEqual([]);
      expect(result.changed).toBe(false);
    });

    it('lint is idempotent — a second pass changes nothing', () => {
      const first = lintRouterosCliCommand(
        '/ip/hotspot/add =name=hs1 =interface=br =address-pool=p =profile=pr =disabled=no =comment=SudaFi-Managed',
      );
      expect(first.changed).toBe(true);
      const second = lintRouterosWords(first.words);
      expect(second.changed).toBe(false);
      expect(second.removedOwnershipMarkers).toEqual([]);
      expect(second.words).toEqual(first.words);
    });

    it('never removes a non-comment parameter, even on an UNSUPPORTED path', () => {
      const result = lintRouterosWords([
        '/ip/hotspot/profile/add',
        '=name=hsp1',
        '=comment=x',
        '=use-radius=no',
        '=unknown-business-prop=1',
      ]);
      expect(result.words).toEqual(['/ip/hotspot/profile/add', '=name=hsp1', '=use-radius=no', '=unknown-business-prop=1']);
      // Only `comment` was metadata-removed; nothing else was touched.
      expect(result.removedOwnershipMarkers).toHaveLength(1);
    });
  });
});
