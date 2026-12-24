import 'reflect-metadata';
import { validate } from 'class-validator';
import { plainToInstance } from 'class-transformer';
import { HOTSPOT_USER_PROFILE_ATTRS } from '@mikrotik-saas/shared-types';
import { mapHotspotUserProfileRows } from '../../core/mikrotik/routeros-profile-mapper';
import { RICHMAN_ON_LOGIN_SCRIPT } from './constants/richman-script';
import { CreateProfileDto } from './dto/create-profile.dto';

describe('Hotspot User Profile Full Sync & Bidirectional Mapping', () => {
  describe('Shared Contract & RouterOS Mapper', () => {
    it('declares add-mac-cookie, mac-cookie-timeout, and on-login in HOTSPOT_USER_PROFILE_ATTRS', () => {
      expect(HOTSPOT_USER_PROFILE_ATTRS['add-mac-cookie']).toBe('addMacCookie');
      expect(HOTSPOT_USER_PROFILE_ATTRS['mac-cookie-timeout']).toBe('macCookieTimeout');
      expect(HOTSPOT_USER_PROFILE_ATTRS['on-login']).toBe('onLogin');
    });

    it('maps RouterOS v6/v7 hotspot profile rows including MAC cookie and on-login', () => {
      const rows = mapHotspotUserProfileRows([
        {
          type: '!re',
          attributes: {
            '.id': '*1',
            name: 'richman-2m',
            'rate-limit': '2M/2M',
            'shared-users': '1',
            'session-timeout': '',
            'idle-timeout': '5m',
            'keepalive-timeout': '2m',
            'address-pool': 'hs-pool-1',
            'add-mac-cookie': 'yes',
            'mac-cookie-timeout': '3d',
            'on-login': RICHMAN_ON_LOGIN_SCRIPT,
          },
        },
      ]);

      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        id: '*1',
        name: 'richman-2m',
        rateLimit: '2M/2M',
        sharedUsers: 1,
        idleTimeout: '5m',
        keepaliveTimeout: '2m',
        addressPool: 'hs-pool-1',
        addMacCookie: true,
        macCookieTimeout: '3d',
        onLogin: RICHMAN_ON_LOGIN_SCRIPT,
      });
    });
  });

  describe('RichMan On-Login Script', () => {
    it('handles both RouterOS v6 (slash) and v7 (ISO dash) date formats and preserves existing email', () => {
      expect(RICHMAN_ON_LOGIN_SCRIPT).toContain('/ip hotspot user find name=$user');
      expect(RICHMAN_ON_LOGIN_SCRIPT).toContain('[:len $curEmail] = 0');
      expect(RICHMAN_ON_LOGIN_SCRIPT).toContain('[:find $d "/"]');
      expect(RICHMAN_ON_LOGIN_SCRIPT).toContain('email=$formatted');
    });
  });

  describe('CreateProfileDto Validation', () => {
    it('accepts sharedUsers>=1, empty sessionTimeout, MAC cookie, and onLoginMode', async () => {
      const dto = plainToInstance(CreateProfileDto, {
        name: 'richman-prof',
        rateLimit: '',
        sharedUsers: 1,
        sessionTimeout: '',
        idleTimeout: '',
        keepaliveTimeout: '2m',
        addMacCookie: true,
        macCookieTimeout: '3d',
        addressPool: 'none',
        onLoginMode: 'RICHMAN',
      });

      const errors = await validate(dto);
      expect(errors).toHaveLength(0);
    });

    it('rejects sharedUsers=0 since RouterOS HotSpot User Profile shared-users is integer >= 1', async () => {
      const dto = plainToInstance(CreateProfileDto, {
        name: 'invalid-shared-users',
        sharedUsers: 0,
      });

      const errors = await validate(dto);
      expect(errors.length).toBeGreaterThan(0);
    });
  });
});
