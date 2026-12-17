import { BaseRouterOsAdapter } from './base-routeros.adapter';
import type { AdapterStageCommandInput } from './routeros-adapter.interface';
import type { PlannedCommandSpec, RouterOsMajorFamily } from '../interfaces/auto-provisioning.interface';
import { isValidRouterOsId } from '../../../core/security/snapshot-integrity.util';
import {
  CANONICAL_DEFAULTS,
  CANONICAL_CARD_ON_LOGIN,
  CANONICAL_CARD_ON_LOGOUT,
  CANONICAL_EXPIRED_TIME_SCRIPT,
  CANONICAL_BACKUP_SCRIPT,
} from '../constants/canonical-scripts';

/**
 * RouterOS 7.x Adapter:
 * - Feature-detected WiFi paths: wifi-qcom/7.13+ (/interface/wifi), 7.0-7.12 (/interface/wifiwave2),
 *   or legacy wireless package (/interface/wireless) if installed.
 * - ROS7 /system/ntp/client/set + /system/ntp/client/servers/add (no primary-ntp legacy attr)
 * - ROS7 safe export flags and user profile attributes
 */
export class RouterOs7Adapter extends BaseRouterOsAdapter {
  readonly family: RouterOsMajorFamily = 'ROS7';

  buildWirelessCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, capabilities, discovery } = input;
    if (!config.wireless?.enabled || capabilities.wirelessStack === 'NONE') {
      return [];
    }

    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const ssid = config.wireless.ssid?.trim() || 'SudaFi-Hotspot';
    const country = config.wireless.country?.trim();
    const pass = config.wireless.password?.trim();

    if (capabilities.wirelessStack === 'WIFI_QCOM' || capabilities.wirelessStack === 'WIFIWAVE2') {
      const basePath =
        capabilities.wirelessStack === 'WIFIWAVE2' ? '/interface/wifiwave2' : '/interface/wifi';
      const candidateIfaces =
        config.wireless.interfaceNames && config.wireless.interfaceNames.length > 0
          ? config.wireless.interfaceNames.filter((n) =>
              discovery.wifiInterfaces.some((w) => w.name === n || w.defaultName === n),
            )
          : discovery.wifiInterfaces.map((w) => w.name);

      for (const ifaceName of candidateIfaces) {
        const matched = discovery.wifiInterfaces.find(
          (w) => w.name === ifaceName || w.defaultName === ifaceName,
        );
        const targetRef =
          matched?.id && isValidRouterOsId(matched.id) ? `=.id=${matched.id}` : `=numbers=${ifaceName}`;

        const words = [
          `${basePath}/set`,
          targetRef,
          '=disabled=no',
          '=configuration.mode=ap',
          `=configuration.ssid=${ssid}`,
        ];
        if (country) {
          words.push(`=configuration.country=${country}`);
        }
        if (pass && pass.length >= 8) {
          words.push('=security.authentication-types=wpa2-psk,wpa3-psk');
          words.push(`=security.passphrase=${pass}`);
        }

        const wifiRbWords = matched
          ? [
              `${basePath}/set`,
              targetRef,
              `=disabled=${matched.disabled ? 'yes' : 'no'}`,
              ...(matched.ssid ? [`=configuration.ssid=${matched.ssid}`] : []),
              ...(matched.mode ? [`=configuration.mode=${matched.mode}`] : []),
            ]
          : undefined;

        cmds.push(
          this.makeCmd(
            order++,
            'WIRELESS_WIFI',
            `تهيئة بث WiFi (${ifaceName}) عبر ${basePath} باسم (${ssid})`,
            words,
            { rollbackWords: wifiRbWords },
          ),
        );
      }
      return cmds;
    }

    // Legacy wireless package installed on RouterOS 7
    if (capabilities.wirelessStack === 'LEGACY_WIRELESS' && discovery.wirelessInterfaces.length > 0) {
      let securityProfile = 'default';
      if (pass && pass.length >= 8) {
        securityProfile = 'sudafi-wifi-sec';
        cmds.push(
          this.makeCmd(
            order++,
            'WIRELESS_WIFI',
            `إنشاء ملف حماية Wireless WPA2 (${securityProfile}) على ROS7`,
            [
              '/interface/wireless/security-profiles/add',
              `=name=${securityProfile}`,
              '=mode=dynamic-keys',
              '=authentication-types=wpa2-psk',
              `=wpa2-pre-shared-key=${pass}`,
            ],
            { createdResourceType: 'wireless-security-profile' },
          ),
        );
      }
      for (const w of discovery.wirelessInterfaces) {
        const ref = w.id && isValidRouterOsId(w.id) ? `=.id=${w.id}` : `=numbers=${w.name}`;
        const words = [
          '/interface/wireless/set',
          ref,
          '=disabled=no',
          '=mode=ap-bridge',
          `=ssid=${ssid}`,
          `=security-profile=${securityProfile}`,
        ];
        if (config.wireless.disableWps !== false) words.push('=wps-mode=disabled');
        if (country) words.push(`=country=${country.toLowerCase()}`);

        const wlRbWords = [
          '/interface/wireless/set',
          ref,
          `=disabled=${w.disabled ? 'yes' : 'no'}`,
          ...(w.ssid ? [`=ssid=${w.ssid}`] : []),
          ...(w.mode ? [`=mode=${w.mode}`] : []),
          ...(w.securityProfile ? [`=security-profile=${w.securityProfile}`] : []),
        ];
        cmds.push(
          this.makeCmd(
            order++,
            'WIRELESS_WIFI',
            `تهيئة واجهة Wireless (${w.name}) باسم (${ssid})`,
            words,
            { rollbackWords: wlRbWords },
          ),
        );
      }
    }

    return cmds;
  }

  buildUserProfileCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];
    const isClean = (config.template || 'CLEAN_SETUP') === 'CLEAN_SETUP';
    const hsProfileName = config.hotspot?.userProfileName?.trim() || CANONICAL_DEFAULTS.USER_PROFILE_NAME;
    const rateLimit = config.hotspot?.defaultRateLimit?.trim() || '2M/5M';
    const sharedUsers =
      config.securityPolicies?.enforceSingleDevice === false
        ? String(config.hotspot?.sharedUsers || 1)
        : '1';
    const keepalive = config.hotspot?.keepaliveTimeout?.trim() || '2m';
    const userProfilesRead = this.collectionRead(discovery, 'hotspotUserProfiles');

    if (isClean && userProfilesRead === 'OK' && this.areActiveSessionsProvenClear(discovery)) {
      // Scoped cleanup: remove old non-default user profiles to avoid card
      // collisions — only on a router PROVEN to have zero active sessions
      // (users of a surviving foreign server may still be using them).
      for (const p of discovery.hotspotUserProfiles) {
        if (p.name !== 'default' && p.name !== hsProfileName && p.id && isValidRouterOsId(p.id)) {
          // R3 — zero sessions is NOT proof of "nobody uses this profile":
          // static cards keep `profile=<name>` while offline. The GLOBAL
          // users list must prove the profile unreferenced first; otherwise
          // the removal is withheld silently (fail-closed, optional cleanup).
          if (!this.isUserProfileUnreferenced(discovery, p.name)) continue;
          cmds.push(
            this.makeCmd(
              order++,
              'USER_PROFILES',
              `إزالة بروفايل المشتركين السابق (${p.name}) لتفادي تضارب الكروت`,
              ['/ip/hotspot/user/profile/remove', `=.id=${p.id}`],
              { safeToRetry: false },
            ),
          );
        }
      }
    }

    // Existence/update decision requires a proven read; an unreadable list can
    // never prove that the user profile is absent (CLEAN_SETUP included).
    if (userProfilesRead !== 'OK') {
      this.pushResolutionIssue(input, {
        kind: 'DISCOVERY_UNKNOWN',
        collection: 'hotspotUserProfiles',
        resourceType: 'Hotspot User Profile',
        identifier: hsProfileName,
        message: `تعذر قراءة بروفايلات المشتركين من الراوتر (الحالة: ${userProfilesRead}) — لا يمكن إثبات غياب البروفايل (${hsProfileName}) أو مطابقته، ولم تُخطط أي إضافة أو تعديل له.`,
      });
      return cmds;
    }

    const existingProf = discovery.hotspotUserProfiles.find((p) => p.name === hsProfileName);

    const useCanonicalCardEngine =
      config.hotspot?.enableLocalUsageScript === true ||
      config.hotspot?.userProfileName === CANONICAL_DEFAULTS.USER_PROFILE_NAME;

    if (!existingProf) {
      const words = [
        '/ip/hotspot/user/profile/add',
        `=name=${hsProfileName}`,
        `=rate-limit=${rateLimit}`,
        `=shared-users=${sharedUsers}`,
        `=keepalive-timeout=${keepalive}`,
        '=status-autorefresh=1m',
        '=transparent-proxy=no',
        '=add-mac-cookie=yes',
        '=mac-cookie-timeout=3d',
      ];
      if (useCanonicalCardEngine) {
        words.push(
          `=on-login=${CANONICAL_CARD_ON_LOGIN}`,
          `=on-logout=${CANONICAL_CARD_ON_LOGOUT}`,
        );
      }
      cmds.push(
        this.makeCmd(
          order++,
          'USER_PROFILES',
          `إنشاء بروفايل مشتركين متوافق مع ROS7 (${hsProfileName}) بسرعة (${rateLimit}) بمحرك الصلاحية المعتمد`,
          words,
          { createdResourceType: 'hotspot-user-profile' },
        ),
      );
    } else if (existingProf.id && isValidRouterOsId(existingProf.id)) {
      const profRbWords = ['/ip/hotspot/user/profile/set', `=.id=${existingProf.id}`];
      if (existingProf.rateLimit !== undefined) profRbWords.push(`=rate-limit=${existingProf.rateLimit}`);
      if (existingProf.sharedUsers !== undefined) profRbWords.push(`=shared-users=${existingProf.sharedUsers}`);
      if (existingProf.keepaliveTimeout !== undefined) {
        profRbWords.push(`=keepalive-timeout=${existingProf.keepaliveTimeout}`);
      }
      const updateWords = [
        '/ip/hotspot/user/profile/set',
        `=.id=${existingProf.id}`,
        `=rate-limit=${rateLimit}`,
        `=shared-users=${sharedUsers}`,
        `=keepalive-timeout=${keepalive}`,
        '=status-autorefresh=1m',
        '=transparent-proxy=no',
        '=add-mac-cookie=yes',
        '=mac-cookie-timeout=3d',
      ];
      if (useCanonicalCardEngine) {
        updateWords.push(
          `=on-login=${CANONICAL_CARD_ON_LOGIN}`,
          `=on-logout=${CANONICAL_CARD_ON_LOGOUT}`,
        );
      }
      cmds.push(
        this.makeCmd(
          order++,
          'USER_PROFILES',
          `تحديث خصائص البروفايل القائم (${hsProfileName}) على RouterOS 7 بمحرك الصلاحية`,
          updateWords,
          { rollbackWords: profRbWords },
        ),
      );
    }

    return cmds;
  }

  buildSchedulerAndSystemCommands(input: AdapterStageCommandInput): PlannedCommandSpec[] {
    const { config, capabilities, discovery } = input;
    let order = input.startOrder;
    const cmds: PlannedCommandSpec[] = [];

    const useCanonicalCardEngine =
      config.hotspot?.enableLocalUsageScript === true ||
      config.hotspot?.userProfileName === CANONICAL_DEFAULTS.USER_PROFILE_NAME;

    if (config.system?.identity?.trim()) {
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          `تعيين هوية الراوتر (${config.system.identity.trim()})`,
          ['/system/identity/set', `=name=${config.system.identity.trim()}`],
        ),
      );
    }

    if (config.system?.timezone?.trim()) {
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          `ضبط المنطقة الزمنية (${config.system.timezone.trim()}) لضمان حساب الصلاحية بدقة`,
          ['/system/clock/set', `=time-zone-name=${config.system.timezone.trim()}`],
        ),
      );
    }

    if (config.system?.ntpEnabled && capabilities.ntpStack === 'NTP_V7') {
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          'تفعيل عميل NTP في RouterOS 7',
          ['/system/ntp/client/set', '=enabled=yes'],
        ),
      );
      const servers = config.system.ntpServers?.length
        ? config.system.ntpServers
        : CANONICAL_DEFAULTS.NTP_SERVERS;
      // Idempotent NTP planning: never re-add a server that already exists on the router
      // (RouterOS 7 rejects duplicates with "failure: duplicate address").
      // - Known table (discovery.ntpServers is an array):
      //     present & active  -> emit nothing (already configured)
      //     present & disabled + valid .id -> emit `set ... =disabled=no` (repair, not add)
      //     absent            -> emit `add`
      // - UNKNOWN table (read failed / snapshot without NTP data): emit `add` anyway so NTP
      //   still gets configured, but the executor may only treat a `duplicate address`
      //   failure as success after it re-reads the table and finds this exact address.
      const knownNtpRows = discovery.ntpServers;
      for (const srv of servers) {
        const existing = knownNtpRows?.find((r) => r.address === srv);
        if (knownNtpRows && existing) {
          if (existing.disabled === true && existing.id && isValidRouterOsId(existing.id)) {
            cmds.push(
              this.makeCmd(
                order++,
                'SCHEDULER_MONITORING',
                `تفعيل خادم التوقيت NTP المعطّل الموجود مسبقاً (${srv})`,
                ['/system/ntp/client/servers/set', `=.id=${existing.id}`, '=disabled=no'],
                { idempotent: true, checkExistingStrategy: 'ntp-server address match', createdResourceType: 'ntp-server' },
              ),
            );
          }
          // Already present and active (or not addressable by .id): never emit a duplicate `add`.
          continue;
        }
        cmds.push(
          this.makeCmd(
            order++,
            'SCHEDULER_MONITORING',
            `إضافة خادم التوقيت NTP (${srv}) في جدول ROS 7`,
            ['/system/ntp/client/servers/add', `=address=${srv}`],
            { idempotent: true, checkExistingStrategy: 'ntp-server address match', createdResourceType: 'ntp-server' },
          ),
        );
      }
    }

    if (config.system?.hideLoginNote) {
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          'إخفاء رسالة الدخول النظامية (System Note)',
          ['/system/note/set', '=show-at-login=no'],
        ),
      );
    }

    // Canonical Card Expiry Engine (every 5 minutes)
    const expSchedName = CANONICAL_DEFAULTS.SCHEDULER_EXPIRED_TIME_NAME;
    if (
      useCanonicalCardEngine &&
      capabilities.supportsScheduler &&
      !discovery.schedulers.some((s) => s.name === expSchedName)
    ) {
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          `تثبيت مجدول انتهاء صلاحية الكروت الدوري (${expSchedName}) كل 5 دقائق`,
          [
            '/system/scheduler/add',
            `=name=${expSchedName}`,
            `=interval=${CANONICAL_DEFAULTS.SCHEDULER_EXPIRED_TIME_INTERVAL}`,
            `=on-event=${CANONICAL_EXPIRED_TIME_SCRIPT}`,
            '=policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive',
            '=comment=SudaFi Card Expiry Engine',
          ],
          { createdResourceType: 'scheduler' },
        ),
      );
    }

    // Canonical Auto Backup Schedule (every 6 hours)
    const backupSchedName = CANONICAL_DEFAULTS.SCHEDULER_BACKUP_NAME;
    if (
      useCanonicalCardEngine &&
      capabilities.supportsScheduler &&
      !discovery.schedulers.some((s) => s.name === backupSchedName)
    ) {
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          `تثبيت مجدول النسخ الاحتياطي الدوري التلقائي (${backupSchedName}) كل 6 ساعات`,
          [
            '/system/scheduler/add',
            `=name=${backupSchedName}`,
            `=interval=${CANONICAL_DEFAULTS.SCHEDULER_BACKUP_INTERVAL}`,
            `=on-event=${CANONICAL_BACKUP_SCRIPT}`,
            '=policy=ftp,reboot,read,write,policy,test,password,sniff,sensitive',
            '=comment=SudaFi Auto Backup Schedule',
          ],
          { createdResourceType: 'scheduler' },
        ),
      );
    }

    if (config.scheduler?.enableAutoBackupSchedule && capabilities.supportsScheduler) {
      const interval = config.scheduler.autoBackupInterval?.trim() || '12h';
      const schedName = 'sudafi-auto-backup';
      if (!discovery.schedulers.some((s) => s.name === schedName)) {
        cmds.push(
          this.makeCmd(
            order++,
            'SCHEDULER_MONITORING',
            `جدولة نسخ احتياطي إضافي كل (${interval})`,
            [
              '/system/scheduler/add',
              `=name=${schedName}`,
              `=interval=${interval}`,
              '=on-event=/export show-sensitive=no file=sudafi-auto-latest',
              '=comment=SudaFi Secondary Backup Schedule',
            ],
            { createdResourceType: 'scheduler' },
          ),
        );
      }
    }

    if (config.scheduler?.enableNetwatch && capabilities.supportsNetwatch) {
      const host = config.scheduler.netwatchHost?.trim() || '8.8.8.8';
      const interval = config.scheduler.netwatchInterval?.trim() || '1m';
      cmds.push(
        this.makeCmd(
          order++,
          'SCHEDULER_MONITORING',
          `تفعيل مراقبة الاتصال Netwatch نحو (${host})`,
          ['/tool/netwatch/add', `=host=${host}`, `=interval=${interval}`, '=comment=SudaFi WAN Monitor'],
          { createdResourceType: 'netwatch' },
        ),
      );
    }

    return cmds;
  }
}
