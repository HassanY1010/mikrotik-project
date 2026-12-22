import { RouterProvisioningService } from './router-provisioning.service';
import { OWNERSHIP_PROVENANCE_CONFIG_NAME } from '../../portal/hotspot-ownership.service';

/**
 * D1 — OWNERSHIP PROVENANCE WRITE GATE (code review 2026-12-22).
 *
 * `persistOwnershipProvenance` decides whether THIS run may record that it
 * CREATED a Hotspot resource (class APP_CONFIGURED / HIGH on the portal
 * publish path). The pre-fix gate accepted any stage whose status was not
 * FAILED/UNKNOWN/COMMAND_SENT/SKIPPED — but adoption and update stages keep
 * the PLANNED `/add` as their command under SKIPPED_VERIFIED / VERIFIED, so a
 * pre-existing (possibly human-created) resource could be retro-marked as
 * ours. That is the exact false-ownership failure this layer prevents.
 *
 * The gate now requires, per resource:
 *   1. a stage whose command is an `/add` on the EXACT resource path AND
 *      declares the EXACT `=name=` being recorded (resource+name binding),
 *   2. status COMMAND_ACCEPTED — the only status either executor emits
 *      immediately after RouterOS accepted the send (API: post-runRawCommand;
 *      LOCAL/Flutter: post-sendCommand / HTTP 2xx). Planned-only
 *      (COMMAND_SENT), adoption (SKIPPED_VERIFIED), update (VERIFIED),
 *      failure (FAILED/UNKNOWN), legacy (SUCCESS) and adoption actions
 *      (MATCHED_EXISTING/UPDATED) never qualify,
 *   3. the post-execution read-back check for that resource is VERIFIED,
 *   4. the row is written for exactly the tenant + device of this run with
 *      configName = OWNERSHIP_PROVENANCE_CONFIG_NAME (D2 marker).
 *
 * These tests exercise the REAL private method (no reimplementation).
 */

const TENANT = 'tenant-d1';
const DEVICE = 'dev-d1';

const PROFILE_ADD =
  '/ip/hotspot/profile/add =name=hsp-sudafi =hotspot-address=10.5.50.1 =dns-name=login.sudafi.net =html-directory=hotspot =login-by=http-chap,mac-cookie =use-radius=no';
const USER_PROFILE_ADD =
  '/ip/hotspot/user/profile/add =name=hsp-sudafi =rate-limit=2M/5M =shared-users=1';
const SERVER_ADD =
  '/ip/hotspot/add =name=hs-sudafi =interface=bridge-hotspot =address-pool=hs-pool =profile=hsp-sudafi =disabled=no';

function makeService() {
  const create = jest.fn().mockResolvedValue({ id: 'cfg-new' });
  const prisma: any = { provisioningConfiguration: { create } };
  const svc = new RouterProvisioningService(prisma, {} as any, {} as any);
  return { svc, create };
}

const dto = (hotspot: Record<string, unknown> = {}): any => ({
  hotspot: {
    dnsName: 'login.sudafi.net',
    profileName: 'hsp-sudafi',
    serverName: 'hs-sudafi',
    ...hotspot,
  },
});

const stage = (command: string, status: string, extra: Record<string, unknown> = {}): any => ({
  stage: 'HOTSPOT_PROFILE',
  command,
  status,
  timestamp: '2026-12-22T10:00:00.000Z',
  ...extra,
});

const checks = (...entries: Array<[string, string]>): any => ({
  checks: entries.map(([key, state]) => ({ key, state })),
});

const NO_CHECKS: any = { checks: [] };

const run = (svc: any, executedStages: any[], verification: any, d: any = dto()) =>
  svc.persistOwnershipProvenance({
    tenantId: TENANT,
    deviceId: DEVICE,
    userId: 'user-1',
    dto: d,
    executedStages,
    verification,
  });

describe('D1 ownership provenance write gate (persistOwnershipProvenance)', () => {
  // =========================================================================
  // NEGATIVE — nothing may be recorded without proof of NEW creation
  // =========================================================================

  it('adoption with SKIPPED_VERIFIED (planned /add kept) records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      // The exact shape the advanced path pushes when the profile already
      // exists with matching properties (router-provisioning.service adoption).
      [stage(USER_PROFILE_ADD, 'SKIPPED_VERIFIED', { error: 'Notice: موجود مسبقاً' })],
      checks(['HOTSPOT_USER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('update-existing with VERIFIED + planned /add records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      // The exact shape of the rate-update branch: the row pre-existed, we
      // only updated it — the planned /add was NEVER executed.
      [stage(PROFILE_ADD, 'VERIFIED', { error: 'Notice: تم تحديث البروفايل الموجود مسبقاً' })],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('generic MATCHED_EXISTING adoption of the server records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [
        stage(SERVER_ADD, 'SKIPPED_VERIFIED', {
          action: 'MATCHED_EXISTING',
          verified: true,
          error: 'Notice: مطابق',
        }),
      ],
      checks(['HOTSPOT_SERVER:hs-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('a planned /add that was never sent (COMMAND_SENT) records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [stage(PROFILE_ADD, 'COMMAND_SENT')],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('plan-only execution (no stage at all, checks VERIFIED) records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(svc, [], checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']));
    expect(create).not.toHaveBeenCalled();
  });

  it('a FAILED execution records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [stage(PROFILE_ADD, 'FAILED', { error: 'failure: already have' })],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('legacy SUCCESS status with a planned /add records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [stage(PROFILE_ADD, 'SUCCESS')],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('accepted send whose read-back check is FAILED or MISSING records NO provenance', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [stage(PROFILE_ADD, 'COMMAND_ACCEPTED')],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'FAILED']),
    );
    expect(create).not.toHaveBeenCalled();

    // Missing checks entirely (verification could not be read) → fail closed.
    await run(svc, [stage(PROFILE_ADD, 'COMMAND_ACCEPTED')], NO_CHECKS);
    expect(create).not.toHaveBeenCalled();

    await run(svc, [stage(PROFILE_ADD, 'COMMAND_ACCEPTED')], undefined as any);
    expect(create).not.toHaveBeenCalled();
  });

  it('creating ANOTHER name never proves ownership of the requested name', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [
        stage(
          '/ip/hotspot/profile/add =name=some-other-profile =hotspot-address=10.5.50.1',
          'COMMAND_ACCEPTED',
        ),
      ],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  it('a /add accepted on ANOTHER resource path never proves this resource', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      // Hotspot USER add (a supported-comment path) accepted for a user —
      // must not prove the server profile of the same run.
      [stage('/ip/hotspot/user/add =name=client-1 =password=x', 'COMMAND_ACCEPTED')],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );
    expect(create).not.toHaveBeenCalled();
  });

  // =========================================================================
  // POSITIVE — actual creation by THIS run, proven and scoped, is recorded
  // =========================================================================

  it('a genuinely created + verified resource records provenance bound to THIS tenant/device', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [stage(PROFILE_ADD, 'COMMAND_ACCEPTED')],
      checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
    );

    expect(create).toHaveBeenCalledTimes(1);
    const data = create.mock.calls[0][0].data;
    // Bound to the exact tenant + device of this run.
    expect(data.tenantId).toBe(TENANT);
    expect(data.deviceId).toBe(DEVICE);
    // D2 marker so the evidence read admits exactly this row.
    expect(data.configName).toBe(OWNERSHIP_PROVENANCE_CONFIG_NAME);
    // Only the resource ACTUALLY created + verified is recorded — the other
    // two names are intentions and stay absent.
    expect(data.hotspotConfig.serverProfileName).toBe('hsp-sudafi');
    expect(data.hotspotConfig.serverName).toBeUndefined();
    expect(data.hotspotConfig.userProfileName).toBeUndefined();
    // Ordinary business configuration is preserved untouched.
    expect(data.hotspotConfig.dnsName).toBe('login.sudafi.net');
  });

  it('all three resources created + verified → all three provenance keys recorded', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [
        stage(PROFILE_ADD, 'COMMAND_ACCEPTED'),
        stage(USER_PROFILE_ADD, 'COMMAND_ACCEPTED'),
        stage(SERVER_ADD, 'COMMAND_ACCEPTED'),
      ],
      checks(
        ['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED'],
        ['HOTSPOT_USER_PROFILE:hsp-sudafi', 'VERIFIED'],
        ['HOTSPOT_SERVER:hs-sudafi', 'VERIFIED'],
      ),
    );

    expect(create).toHaveBeenCalledTimes(1);
    const data = create.mock.calls[0][0].data;
    expect(data.hotspotConfig.serverProfileName).toBe('hsp-sudafi');
    expect(data.hotspotConfig.userProfileName).toBe('hsp-sudafi');
    expect(data.hotspotConfig.serverName).toBe('hs-sudafi');
  });

  it('creation of one resource never leaks ownership of another (partial run)', async () => {
    const { svc, create } = makeService();
    await run(
      svc,
      [
        stage(SERVER_ADD, 'COMMAND_ACCEPTED'),
        // The user profile was ADOPTED (pre-existing, matching) in the same run.
        stage(USER_PROFILE_ADD, 'SKIPPED_VERIFIED', { error: 'Notice: موجود مسبقاً' }),
      ],
      checks(
        ['HOTSPOT_SERVER:hs-sudafi', 'VERIFIED'],
        ['HOTSPOT_USER_PROFILE:hsp-sudafi', 'VERIFIED'],
      ),
    );

    expect(create).toHaveBeenCalledTimes(1);
    const data = create.mock.calls[0][0].data;
    expect(data.hotspotConfig.serverName).toBe('hs-sudafi');
    expect(data.hotspotConfig.userProfileName).toBeUndefined();
    expect(data.hotspotConfig.serverProfileName).toBeUndefined();
  });

  it('a failed provenance WRITE never breaks the caller (fail closed, no throw)', async () => {
    const { svc } = makeService();
    const failingPrisma: any = {
      provisioningConfiguration: {
        create: jest.fn().mockRejectedValue(new Error('connection lost')),
      },
    };
    const failingSvc = new RouterProvisioningService(failingPrisma, {} as any, {} as any);
    await expect(
      run(
        failingSvc,
        [stage(PROFILE_ADD, 'COMMAND_ACCEPTED')],
        checks(['HOTSPOT_SERVER_PROFILE:hsp-sudafi', 'VERIFIED']),
      ),
    ).resolves.toBeUndefined();
    expect(failingPrisma.provisioningConfiguration.create).toHaveBeenCalledTimes(1);
    // The failure is swallowed — no provenance row exists, the run continues.
    expect(svc).toBeDefined();
  });
});
