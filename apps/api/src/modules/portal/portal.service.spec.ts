import { Test, TestingModule } from '@nestjs/testing';
import { PortalService } from './portal.service';
import { PortalCompilerService } from './portal-compiler.service';
import { DevicesService } from '../devices/devices.service';
import { AgentService } from '../agent/agent.service';
import { NotFoundException } from '@nestjs/common';
import {
  HotspotPortalThemePreset,
  HotspotPortalLoginMethod,
  AgentCommandType,
} from '@mikrotik-saas/shared-types';
import { MikrotikClientFactory } from '../../core/mikrotik/mikrotik-client.factory';
import { HOTSPOT_PAGE_PROBE } from './hotspot-page-probe';

/**
 * RouterOS reply for `/ip/hotspot/print`: ONE ENABLED Hotspot server bound to
 * the given profile. The unified target resolver refuses to publish unless the
 * chosen profile is referenced by an ENABLED server (a profile that merely
 * exists is not proof that the portal is served), so every fake router that
 * exposes profiles must also expose the bound server. Tests that specifically
 * cover a missing / disabled server keep their own empty reply.
 */
const hsServerReply = (profileName: string) => [
  {
    type: '!re',
    attributes: { '.id': '*s1', name: 'hs-sudafi', interface: 'bridge-local', profile: profileName },
  },
];

describe('PortalService & PortalCompilerService (Task 5.1)', () => {
  let portalService: PortalService;
  let compilerService: PortalCompilerService;
  let devicesService: any;
  let agentService: any;

  const mockTenantId = 'tenant-uuid-1';
  const mockDeviceId = 'device-uuid-1';

  beforeEach(async () => {
    devicesService = {
      findById: jest.fn().mockResolvedValue({
        id: mockDeviceId,
        tenantId: mockTenantId,
        name: 'Main Router',
      }),
    };

    agentService = {
      queueCommand: jest.fn().mockResolvedValue({
        id: 'cmd-queued-uuid-1',
        status: 'PENDING',
      }),
    };

    const module: TestingModule = await Test.createTestingModule({
      providers: [
        PortalService,
        PortalCompilerService,
        { provide: DevicesService, useValue: devicesService },
        { provide: AgentService, useValue: agentService },
      ],
    }).compile();

    portalService = module.get<PortalService>(PortalService);
    compilerService = module.get<PortalCompilerService>(PortalCompilerService);
  });

  describe('PortalCompilerService', () => {
    it('should sanitize HTML inputs to prevent XSS attacks', () => {
      const malicious = '<script>alert("XSS")</script>&"\'';
      const clean = compilerService.sanitizeText(malicious);
      expect(clean).not.toContain('<script>');
      expect(clean).toContain('&lt;script&gt;');
      expect(clean).toContain('&amp;');
      expect(clean).toContain('&quot;');
    });

    it('should sanitize CSS input against expression and javascript injection', () => {
      const badCss = 'body { color: red; background: expression(alert(1)); behavior: url(x); }';
      const clean = compilerService.sanitizeCss(badCss);
      expect(clean).not.toContain('expression');
      expect(clean).not.toContain('behavior');
      expect(clean).toContain('color: red;');
    });

    it('should neutralize custom CSS that tries to hide authentication fields', () => {
      const html = compilerService.compileLoginHtml(
        {
          id: 'tpl-guard',
          tenantId: mockTenantId,
          name: 'Guard Test',
          themePreset: HotspotPortalThemePreset.MODERN_DARK,
          networkName: 'Guard Net',
          title: 'مرحباً',
          subtitle: 'أدخل الكرت',
          loginMethod: HotspotPortalLoginMethod.BOTH,
          showRemainingTime: true,
          isDefault: true,
          customCss: '.fi{display:none}#username{visibility:hidden}body{opacity:0}.sup{display:none}',
        } as any,
        'router',
      );

      // Hiding declarations on auth elements / blanket selectors are stripped
      expect(html).not.toMatch(/#username\s*\{\s*visibility\s*:\s*hidden/);
      expect(html).not.toMatch(/body\s*\{\s*opacity\s*:\s*0\s*\}/);
      expect(html).not.toMatch(/\.fi\s*\{\s*display\s*:\s*none/);
      // Decorative rules are left untouched
      expect(html).toContain('.sup{display:none}');
      // Defensive guard is emitted AFTER the user CSS and covers the core fields
      const guardIdx = html.indexOf('.card,.fg,.fl');
      const customIdx = html.indexOf('.sup{display:none}');
      expect(guardIdx).toBeGreaterThan(customIdx);
      expect(guardIdx).toBeGreaterThan(-1);
      expect(html).toContain('#username');
      expect(html).toContain('#submitBtn');
      // Budget must hold with guard + custom CSS
      expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(4096);
    });

    it('should strip </style> breakout attempts from customCss', () => {
      const html = compilerService.compileLoginHtml(
        {
          id: 'tpl-breakout',
          tenantId: mockTenantId,
          name: 'Breakout Test',
          themePreset: HotspotPortalThemePreset.MODERN_DARK,
          networkName: 'Breakout Net',
          title: 'مرحباً',
          subtitle: 'أدخل الكرت',
          loginMethod: HotspotPortalLoginMethod.VOUCHER,
          showRemainingTime: true,
          isDefault: true,
          customCss: '}</style><script>alert(1)</script><style>{',
        } as any,
        'router',
      );

      // Exactly one (legit) closing style tag remains — no breakout
      expect((html.match(/<\/style>/g) || []).length).toBe(1);
      expect(Buffer.byteLength(html, 'utf8')).toBeLessThan(4096);
    });

    it('should compile login.html with RouterOS variables in router mode', () => {
      const config = {
        id: 'tpl-1',
        tenantId: mockTenantId,
        name: 'Test Dark',
        themePreset: HotspotPortalThemePreset.MODERN_DARK,
        networkName: 'Starlink Test',
        title: 'مرحباً',
        subtitle: 'أدخل الكرت',
        logoUrl: null,
        primaryColor: '#0EA5E9',
        accentColor: '#10B981',
        backgroundColor: '#0F172A',
        cardColor: '#1E293B',
        textColor: '#F8FAFC',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: true,
        footerText: 'SudaFi Cloud',
        isDefault: true,
        syncStatus: 'DRAFT',
        createdAt: new Date().toISOString(),
        updatedAt: new Date().toISOString(),
      };

      const html = compilerService.compileLoginHtml(config as any, 'router');
      expect(html).toContain('$(link-login-only)');
      expect(html).toContain('$(link-orig)');
      expect(html).toContain('$(error)');
      expect(html).toContain('Starlink Test');
    });

    it('should compile safe preview mode with # action and no unparsed syntax errors', () => {
      const config = {
        id: 'tpl-1',
        tenantId: mockTenantId,
        name: 'Test Dark',
        themePreset: HotspotPortalThemePreset.MODERN_DARK,
        networkName: 'Starlink Test',
        title: 'مرحباً',
        subtitle: 'أدخل الكرت',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: true,
        isDefault: true,
      };

      const html = compilerService.compileLoginHtml(config as any, 'preview');
      expect(html).toContain('action="#"');
      expect(html).not.toContain('$(link-login-only)');
    });
  });

  describe('PortalService', () => {
    it('should list templates and provide default preset initially', async () => {
      const templates = await portalService.listTemplates(mockTenantId);
      expect(templates.length).toBeGreaterThan(0);
      expect(templates[0].tenantId).toBe(mockTenantId);
      expect(templates[0].isDefault).toBe(true);
    });

    it('should create and update a custom portal template', async () => {
      const created = await portalService.createTemplate(mockTenantId, {
        name: 'تصميم العيد',
        networkName: 'شبكة الواحة',
        primaryColor: '#F59E0B',
        accentColor: '#EF4444',
      });

      expect(created.name).toBe('تصميم العيد');
      expect(created.primaryColor).toBe('#F59E0B');

      const updated = await portalService.updateTemplate(mockTenantId, created.id, {
        networkName: 'شبكة الواحة الجديدة',
      });

      expect(updated.networkName).toBe('شبكة الواحة الجديدة');
    });

    it('should successfully publish portal to router via Agent command', async () => {
      const templates = await portalService.listTemplates(mockTenantId);
      const targetTpl = templates[0];

      const res = await portalService.publishToRouter(mockTenantId, mockDeviceId, {
        templateId: targetTpl.id,
        directoryName: 'hotspot',
      });

      expect(res.status).toBe('PENDING');
      expect(res.directoryName).toBe('hotspot');
      expect(res.filesCount).toBe(3); // login.html, status.html, md5.js

      // Check agentService.queueCommand was called
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
          payload: expect.objectContaining({
            directoryName: 'hotspot',
            files: expect.arrayContaining([
              expect.objectContaining({ name: 'login.html' }),
              expect.objectContaining({ name: 'status.html' }),
            ]),
          }),
        }),
      );
    });

    it('should inspect hotspot directory and detect profiles and existing files', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: string[]) => {
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [
              { type: '!re', attributes: { name: 'hsprof1', 'html-directory': 'hotspot', comment: 'SudaFi-Profile' } },
            ];
          }
          if (cmd[0] === '/file/print') {
            return [
              { type: '!re', attributes: { name: 'hotspot/login.html' } },
              { type: '!re', attributes: { name: 'hotspot/alogin.html' } },
            ];
          }
          return [];
        }),
      };

      const mockFactory: any = {
        getClient: jest.fn().mockResolvedValue(mockClient),
      };

      devicesService.findById.mockResolvedValueOnce({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);
      const info = await service.inspectHotspot(mockTenantId, mockDeviceId);

      expect(info.activeDirectory).toBe('hotspot');
      expect(info.existingFilesCount).toBe(2);
      expect(info.profiles[0].name).toBe('hsprof1');
    });

    it('should reject imported files bundle if missing HTML file', async () => {
      await expect(
        portalService.publishToRouter(mockTenantId, mockDeviceId, {
          files: [
            { name: 'style.css', content: 'body { color: red; }' },
            { name: 'logo.png', content: 'base64...' },
          ],
        }),
      ).rejects.toThrow('يجب أن يحتوي مجلد الصفحة المستوردة على ملف HTML رئيسي');
    });

    it('should reject dangerous executable file extensions in imported files', async () => {
      await expect(
        portalService.publishToRouter(mockTenantId, mockDeviceId, {
          files: [
            { name: 'login.html', content: '<html><body>test</body></html>' },
            { name: 'trojan.exe', content: 'malicious' },
          ],
        }),
      ).rejects.toThrow('امتداد الملف (.exe) محظور لأسباب أمنية');
    });

    it('should throw ConflictException if target directory has existing files and overwrite is not confirmed', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: string[]) => {
          if (cmd[0] === '/file/print') {
            return [
              { type: '!re', attributes: { name: 'hotspot-staging/login.html' } },
              { type: '!re', attributes: { name: 'hotspot-staging/style.css' } },
            ];
          }
          return [];
        }),
      };

      const mockFactory: any = {
        getClient: jest.fn().mockResolvedValue(mockClient),
      };

      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      await expect(
        service.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [
            { name: 'login.html', content: '<h1>New Portal</h1>' },
          ],
          overwriteConfirmed: false,
        }),
      ).rejects.toThrow('المجلد المرحلي (hotspot-staging) يحتوي بالفعل على 2 ملفات سابقة');
    });

    it('should publish and verify files in staging directory and preserve original profile settings', async () => {
      const executedCommands: (string | Buffer)[][] = [];
      // Stateful profile: profile/set actually updates html-directory so the
      // new read-after-write verification can confirm the switch.
      let profileHtmlDir = 'original-hotspot';
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [
              { type: '!re', attributes: { '.id': '*1', name: 'hsprof1', 'html-directory': profileHtmlDir, comment: 'SudaFi-Profile' } },
            ];
          }
          if (cmd[0] === '/ip/hotspot/profile/set') {
            const htmlDirWord = cmd.find(
              (c) => typeof c === 'string' && (c as string).startsWith('=html-directory='),
            );
            if (typeof htmlDirWord === 'string') {
              profileHtmlDir = htmlDirWord.slice('=html-directory='.length);
            }
            return [{ type: '!done' }];
          }
          if (cmd[0] === '/file/print' && typeof cmd[1] === 'string' && cmd[1]?.startsWith('?name=')) {
            return []; // file doesn't exist yet
          }
          if (cmd[0] === '/file/print') {
            // Sizes must match the exact bytes sent (fail-closed exact check)
            return [
              {
                type: '!re',
                attributes: {
                  name: 'hotspot-staging/login.html',
                  size: String(Buffer.byteLength('<h1>New Portal</h1>', 'utf8')),
                },
              },
              {
                type: '!re',
                attributes: {
                  name: 'hotspot-staging/css/style.css',
                  size: String(Buffer.byteLength('body { margin: 0; }', 'utf8')),
                },
              },
            ];
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = {
        getClient: jest.fn().mockResolvedValue(mockClient),
      };

      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      const res = await service.publishToRouter(mockTenantId, mockDeviceId, {
        directoryName: 'hotspot',
        files: [
          { name: 'login.html', content: '<h1>New Portal</h1>' },
          { name: 'css/style.css', content: 'body { margin: 0; }' },
        ],
        overwriteConfirmed: true,
      });

      expect(res.status).toBe('COMPLETED');
      expect(res.stagingDirectory).toBe('hotspot-staging');
      expect(res.originalProfileName).toBe('hsprof1');
      expect(res.originalHtmlDirectory).toBe('original-hotspot');
      expect(res.rollbackSupported).toBe(true);
      expect(res.filesWritten).toEqual(['login.html', 'css/style.css']);
      expect(res.filesVerified).toEqual(['login.html', 'css/style.css']);
      // Read-back verification & unified reporting
      expect(res.profileUpdated).toBe('hsprof1');
      expect(res.profileSwitchVerified).toBe(true);
      expect(res.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
      expect(res.profileResolution).toBe('bound-server');
      expect(res.loginHtmlExpectedBytes).toBe(Buffer.byteLength('<h1>New Portal</h1>', 'utf8'));
      expect(res.loginHtmlVerifiedBytes).toBe(Buffer.byteLength('<h1>New Portal</h1>', 'utf8'));
    });

    it('should abort immediately and NOT activate profile if file 2 fails to upload', async () => {
      let filesAddedCount = 0;
      const executedCommands: (string | Buffer)[][] = [];

      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [
              { type: '!re', attributes: { '.id': '*1', name: 'hsprof1', 'html-directory': 'original-active-hotspot', comment: 'SudaFi-Profile' } },
            ];
          }
          if (cmd[0] === '/file/print' && typeof cmd[1] === 'string' && cmd[1]?.startsWith('?name=')) {
            return [];
          }
          if (cmd[0] === '/file/add') {
            filesAddedCount++;
            if (filesAddedCount === 2) {
              // Simulate network failure or router disk error on file 2
              return [{ type: '!trap', attributes: { message: 'Connection reset or write error' } }];
            }
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = {
        getClient: jest.fn().mockResolvedValue(mockClient),
      };

      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      await expect(
        service.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [
            { name: 'login.html', content: '<h1>Step 1</h1>' },
            { name: 'broken.css', content: 'body {}' },
          ],
          overwriteConfirmed: true,
        }),
      ).rejects.toThrow('تعذر إنشاء ملف (hotspot-staging/broken.css) على الراوتر');

      // Crucial verification: /ip/hotspot/profile/set was NEVER executed!
      const profileSetExecuted = executedCommands.some((c) => c[0] === '/ip/hotspot/profile/set');
      expect(profileSetExecuted).toBe(false);
    });

    it('should reject corrupted base64 binary content with an informative error', async () => {
      devicesService.findById.mockResolvedValueOnce({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      await expect(
        portalService.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [
            { name: 'login.html', content: '<h1>Test</h1>' },
            { name: 'corrupted-image.png', content: '    ', encoding: 'base64' },
          ],
        }),
      ).rejects.toThrow('فارغ أو تالف وغير صالح');
    });

    it('should send binary files as raw Buffer to prevent UTF-8 text corruption', async () => {
      const executedCommands: (string | Buffer)[][] = [];
      const binaryData = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A]); // PNG header bytes
      const base64Data = binaryData.toString('base64');
      let profileHtmlDir = 'hotspot';

      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [{ type: '!re', attributes: { '.id': '*1', name: 'hsprof1', 'html-directory': profileHtmlDir, comment: 'SudaFi-Profile' } }];
          }
          if (cmd[0] === '/ip/hotspot/profile/set') {
            const htmlDirWord = cmd.find(
              (c) => typeof c === 'string' && (c as string).startsWith('=html-directory='),
            );
            if (typeof htmlDirWord === 'string') {
              profileHtmlDir = htmlDirWord.slice('=html-directory='.length);
            }
            return [{ type: '!done' }];
          }
          if (cmd[0] === '/file/print') {
            return [
              {
                type: '!re',
                attributes: {
                  name: 'hotspot-staging/login.html',
                  size: String(Buffer.byteLength('<h1>Test</h1>', 'utf8')),
                },
              },
              { type: '!re', attributes: { name: 'hotspot-staging/logo.png', size: '8' } },
            ];
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = {
        getClient: jest.fn().mockResolvedValue(mockClient),
      };

      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      const res = await service.publishToRouter(mockTenantId, mockDeviceId, {
        directoryName: 'hotspot',
        files: [
          { name: 'login.html', content: '<h1>Test</h1>' },
          { name: 'logo.png', content: base64Data, encoding: 'base64' },
        ],
        overwriteConfirmed: true,
      });

      // Find the /file/add command for logo.png
      const addCmd = executedCommands.find(
        (c) => c[0] === '/file/add' && typeof c[1] === 'string' && c[1].includes('logo.png'),
      );
      expect(addCmd).toBeDefined();

      const contentsWord = addCmd![2];
      expect(Buffer.isBuffer(contentsWord)).toBe(true);
      // Verify raw bytes match original PNG header without UTF-8 expansion
      const expectedBuffer = Buffer.concat([Buffer.from('=contents='), binaryData]);
      expect(contentsWord).toEqual(expectedBuffer);
      // Read-back verification still succeeds for mixed text+binary bundles
      expect(res.profileSwitchVerified).toBe(true);
      expect(res.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
      expect(res.loginHtmlExpectedBytes).toBe(Buffer.byteLength('<h1>Test</h1>', 'utf8'));
      expect(res.loginHtmlVerifiedBytes).toBe(Buffer.byteLength('<h1>Test</h1>', 'utf8'));
    });

    it('should successfully rollback profile to previous html-directory', async () => {
      const executedCommands: (string | Buffer)[][] = [];
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [{ type: '!re', attributes: { '.id': '*1', name: 'hsprof1', 'html-directory': 'hotspot-staging', comment: 'SudaFi-Profile' } }];
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = {
        getClient: jest.fn().mockResolvedValue(mockClient),
      };

      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      const rollbackRes = await service.rollbackProfile(mockTenantId, mockDeviceId, {
        profileName: 'hsprof1',
        htmlDirectory: 'hotspot-previous',
      });

      expect(rollbackRes.success).toBe(true);
      expect(rollbackRes.profile).toBe('hsprof1');
      expect(rollbackRes.htmlDirectory).toBe('hotspot-previous');
      expect(executedCommands).toContainEqual([
        '/ip/hotspot/profile/set',
        '=.id=*1',
        '=html-directory=hotspot-previous',
      ]);
    });

    it('should fail publishing if device does not belong to tenant', async () => {
      devicesService.findById.mockResolvedValueOnce(null);

      await expect(
        portalService.publishToRouter(mockTenantId, 'unknown-device', {}),
      ).rejects.toThrow(NotFoundException);
    });

    it('should compile pre-built template with customized networkName and USER_PASS loginMethod', async () => {
      const res = await portalService.publishToRouter(mockTenantId, mockDeviceId, {
        themePreset: 'MODERN_DARK',
        networkName: 'شبكة النور السريعة',
        loginMethod: 'USER_PASS',
      });

      expect(res.status).toBe('PENDING');
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
          payload: expect.objectContaining({
            files: expect.arrayContaining([
              expect.objectContaining({
                name: 'login.html',
                content: expect.stringContaining('شبكة النور السريعة'),
              }),
            ]),
          }),
        }),
      );

      const lastCall = agentService.queueCommand.mock.calls[agentService.queueCommand.mock.calls.length - 1];
      const loginHtmlFile = lastCall[2].payload.files.find((f: any) => f.name === 'login.html');
      expect(loginHtmlFile.content).toContain('type="password"');
      expect(loginHtmlFile.content).toContain('شبكة النور السريعة');
    });

    it('should compile pre-built template with customized networkName and VOUCHER loginMethod', async () => {
      const res = await portalService.publishToRouter(mockTenantId, mockDeviceId, {
        themePreset: 'STARLINK_CYAN',
        networkName: 'Starlink Custom WiFi',
        loginMethod: 'VOUCHER',
      });

      expect(res.status).toBe('PENDING');
      const lastCall = agentService.queueCommand.mock.calls[agentService.queueCommand.mock.calls.length - 1];
      const loginHtmlFile = lastCall[2].payload.files.find((f: any) => f.name === 'login.html');
      expect(loginHtmlFile.content).toContain('Starlink Custom WiFi');
      expect(loginHtmlFile.content).toContain('كود كرت الإنترنت');
      expect(loginHtmlFile.content).toContain('type="hidden" id="password"');
    });

    it('forwards the bound html-directory approval AND the server session identity to the agent queue', async () => {
      const approval = {
        routerIdentity: '',
        tenantId: mockTenantId,
        deviceId: mockDeviceId,
        serverId: '*s1',
        serverName: 'hs-sudafi',
        profileName: 'hsprof1',
        profileId: '*1',
        currentHtmlDirectory: 'hotspot',
        desiredHtmlDirectory: 'hotspot-staging',
      };

      await portalService.publishToRouter(mockTenantId, mockDeviceId, {
        themePreset: 'MODERN_DARK',
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: approval,
      });

      // The queued command carries BOTH the operator's bound approval and
      // THIS server's own session identity — the worker re-validates the
      // approval against them instead of trusting client-chosen values.
      expect(agentService.queueCommand).toHaveBeenCalledWith(
        mockTenantId,
        mockDeviceId,
        expect.objectContaining({
          type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
          payload: expect.objectContaining({
            htmlDirectoryConfirmed: true,
            htmlDirectoryApproval: approval,
            publishContext: {
              routerIdentity: '',
              tenantId: mockTenantId,
              deviceId: mockDeviceId,
            },
          }),
        }),
      );
    });

    it('should keep compiled login.html under 4096 bytes with visible username field, valid JS, CHAP+PAP support, and light theme contrast', () => {
      const modes = [
        HotspotPortalLoginMethod.VOUCHER,
        HotspotPortalLoginMethod.USER_PASS,
        HotspotPortalLoginMethod.BOTH,
      ];

      for (const loginMethod of modes) {
        const html = compilerService.compileLoginHtml(
          {
            id: 'tpl-light',
            tenantId: mockTenantId,
            name: 'Minimal Light',
            themePreset: HotspotPortalThemePreset.MINIMAL_LIGHT,
            networkName: 'SudaFi Test Net',
            title: 'أهلاً بك',
            subtitle: 'أدخل الكرت',
            primaryColor: '#2563EB',
            accentColor: '#10B981',
            backgroundColor: '#F8FAFC',
            cardColor: '#FFFFFF',
            textColor: '#0F172A',
            loginMethod,
            showRemainingTime: true,
            footerText: 'SudaFi',
          } as any,
          'router',
        );

        const byteLen = Buffer.byteLength(html, 'utf8');
        expect(byteLen).toBeLessThan(4096);
        expect(html).toContain('id="username"');
        expect(html).toContain('name="username"');
        expect(html).toContain('id="password"');
        expect(html).toContain('name="password"');
        expect(html).toContain('id="submitBtn"');
        expect(html).toContain('$(link-login-only)');
        expect(html).toContain('$(link-orig)');
        expect(html).toContain('$(error)');
        expect(html).toContain('$(if chap-id)');
        expect(html).toContain('$(chap-id)');
        expect(html).toContain('$(chap-challenge)');
        expect(html).toContain('color:#0F172A');

        const scriptMatches = Array.from(html.matchAll(/<script>([\s\S]*?)<\/script>/g));
        expect(scriptMatches.length).toBeGreaterThan(0);
        for (const m of scriptMatches) {
          expect(() => new Function(m[1])).not.toThrow();
        }
        const md5Js = compilerService.compileMd5Js();
        expect(Buffer.byteLength(md5Js, 'utf8')).toBeLessThan(4096);
        expect(() => new Function(md5Js)).not.toThrow();
      }
    });

    it('should reject post-upload verification if RouterOS truncated login.html size', async () => {
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [{ type: '!re', attributes: { '.id': '*1', name: 'hsprof1', 'html-directory': 'hotspot', comment: 'SudaFi-Profile' } }];
          }
          if (cmd[0] === '/file/print' && typeof cmd[1] === 'string' && cmd[1].startsWith('?name=')) {
            return [];
          }
          if (cmd[0] === '/file/print') {
            return [
              { type: '!re', attributes: { name: 'hotspot-staging/login.html', size: '10' } },
            ];
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = { getClient: jest.fn().mockResolvedValue(mockClient) };
      devicesService.findById.mockResolvedValueOnce({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);
      await expect(
        service.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [{ name: 'login.html', content: '<html><body><input id="username" name="username"></body></html>' }],
          overwriteConfirmed: true,
        }),
      ).rejects.toThrow('رُفع بحجم ناقص على الراوتر');
    });

    it('should reject text files above the central size budget BEFORE any router connection', async () => {
      const oversizedCss = `/* ${'x'.repeat(5000)} */`;

      await expect(
        portalService.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [
            { name: 'login.html', content: '<html><body><input name="username"></body></html>' },
            { name: 'big.css', content: oversizedCss },
          ],
        }),
      ).rejects.toThrow('يتجاوز الميزانية الآمنة');
    });

    it('should fail explicitly when the router exposes no hotspot profile (no false success)', async () => {
      const executedCommands: (string | Buffer)[][] = [];
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/profile/print') return [];
          if (cmd[0] === '/ip/hotspot/print') return [];
          if (cmd[0] === '/file/print') return [];
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = { getClient: jest.fn().mockResolvedValue(mockClient) };
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      await expect(
        service.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [{ name: 'login.html', content: '<h1>x</h1>' }],
          overwriteConfirmed: true,
        }),
      ).rejects.toThrow('لا يوجد أي Hotspot Server على الراوتر');

      // Hard guarantee: neither the profile nor any file was touched
      expect(executedCommands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
      expect(executedCommands.some((c) => c[0] === '/file/add')).toBe(false);
    });

    it('should verify profile switch via read-back and roll back when the value does not stick', async () => {
      const executedCommands: (string | Buffer)[][] = [];
      // profile/set returns !done but the value does NOT persist (silent
      // write failure) — read-after-write verification must catch it.
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/print') return hsServerReply('hsprof1');
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [
              { type: '!re', attributes: { '.id': '*1', name: 'hsprof1', 'html-directory': 'original-hotspot', comment: 'SudaFi-Profile' } },
            ];
          }
          if (cmd[0] === '/ip/hotspot/profile/set') {
            return [{ type: '!done' }]; // intentionally does not persist
          }
          if (cmd[0] === '/file/print' && typeof cmd[1] === 'string' && cmd[1]?.startsWith('?name=')) {
            return [];
          }
          if (cmd[0] === '/file/print') {
            return [
              {
                type: '!re',
                attributes: {
                  name: 'hotspot-staging/login.html',
                  size: String(Buffer.byteLength('<h1>Hi</h1>', 'utf8')),
                },
              },
            ];
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = { getClient: jest.fn().mockResolvedValue(mockClient) };
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      await expect(
        service.publishToRouter(mockTenantId, mockDeviceId, {
          directoryName: 'hotspot',
          files: [{ name: 'login.html', content: '<h1>Hi</h1>' }],
          overwriteConfirmed: true,
        }),
      ).rejects.toThrow('فشل تفعيل البروفايل');

      // The staging switch was attempted...
      expect(executedCommands).toContainEqual([
        '/ip/hotspot/profile/set',
        '=.id=*1',
        '=html-directory=hotspot-staging',
      ]);
      // ...and the original directory was restored via rollback
      expect(executedCommands).toContainEqual([
        '/ip/hotspot/profile/set',
        '=.id=*1',
        '=html-directory=original-hotspot',
      ]);
    });

    it('should discover the profile bound to the enabled Hotspot server when applyToProfile is empty', async () => {
      const executedCommands: (string | Buffer)[][] = [];
      const profileDirs: Record<string, string> = { '*1': 'hotspot', '*2': 'hotspot' };
      const mockClient = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          executedCommands.push(cmd);
          if (cmd[0] === '/ip/hotspot/profile/print') {
            return [
              { type: '!re', attributes: { '.id': '*1', name: 'default', 'html-directory': profileDirs['*1'], comment: 'SudaFi-Profile' } },
              { type: '!re', attributes: { '.id': '*2', name: 'hsprof1', 'html-directory': profileDirs['*2'], comment: 'SudaFi-Profile' } },
            ];
          }
          if (cmd[0] === '/ip/hotspot/print') {
            return [
              {
                type: '!re',
                attributes: { '.id': '*s1', name: 'hs-sudafi', interface: 'bridge-local', profile: 'hsprof1' },
              },
            ];
          }
          if (cmd[0] === '/ip/hotspot/profile/set') {
            const idWord = cmd.find((c) => typeof c === 'string' && (c as string).startsWith('=.id='));
            const htmlDirWord = cmd.find(
              (c) => typeof c === 'string' && (c as string).startsWith('=html-directory='),
            );
            if (typeof idWord === 'string' && typeof htmlDirWord === 'string') {
              profileDirs[idWord.slice('=.id='.length)] = htmlDirWord.slice('=html-directory='.length);
            }
            return [{ type: '!done' }];
          }
          if (cmd[0] === '/file/print' && typeof cmd[1] === 'string' && cmd[1]?.startsWith('?name=')) {
            return [];
          }
          if (cmd[0] === '/file/print') {
            return [
              {
                type: '!re',
                attributes: {
                  name: 'hotspot-staging/login.html',
                  size: String(Buffer.byteLength('<h1>Hi</h1>', 'utf8')),
                },
              },
            ];
          }
          return [{ type: '!done' }];
        }),
      };

      const mockFactory: any = { getClient: jest.fn().mockResolvedValue(mockClient) };
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });

      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();

      const service = module.get<PortalService>(PortalService);

      const res = await service.publishToRouter(mockTenantId, mockDeviceId, {
        directoryName: 'hotspot',
        // Empty target = discovery: the profile is taken from the ENABLED
        // server binding, never from a "first profile wins" fallback.
        applyToProfile: '',
        files: [{ name: 'login.html', content: '<h1>Hi</h1>' }],
        overwriteConfirmed: true,
      });

      expect(res.status).toBe('COMPLETED');
      expect(res.profileResolution).toBe('bound-server');
      expect(res.serverInterface).toBe('bridge-local');
      expect(res.profileUpdated).toBe('hsprof1');
      expect(res.profileSwitchVerified).toBe(true);
      expect(res.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
      // The unrelated 'default' profile was NOT touched
      const defaultTouched = executedCommands.some(
        (c) => c[0] === '/ip/hotspot/profile/set' && (c as string[]).includes('=.id=*1'),
      );
      expect(defaultTouched).toBe(false);
    });

    // --- A. Unified target resolution: no silent fallback, no false success ---

    it('should reject a requested profile that does not exist instead of substituting another one', async () => {
      const router = makeDirectRouter({ profile: { name: 'hsprof1' } });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: 'hsprof-not-there' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('REQUESTED_PROFILE_NOT_FOUND');
      // Nothing was uploaded and no setting was touched
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    });

    it('should refuse to publish when the requested profile exists but no enabled server is bound to it', async () => {
      const router = makeDirectRouter({
        profile: { name: 'lonely-profile' },
        serverProfile: 'some-other-profile',
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: 'lonely-profile' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('PROFILE_NOT_BOUND_TO_SERVER');
      expect(err.message).toContain('وجود البروفايل وحده ليس دليلاً');
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    });

    it('should refuse to publish when every Hotspot server is disabled', async () => {
      const router = makeDirectRouter({ profile: { name: 'hsprof1' }, serverDisabled: true });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: '' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('NO_HOTSPOT_SERVER');
      expect(err.message).toContain('معطّل');
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    });

    it('should refuse an ambiguous target (servers on different profiles) and disambiguate by interface', async () => {
      const router = makeDirectRouter({
        profile: { name: 'hsprof1' },
        extraProfiles: [{ id: '*9', name: 'other-profile', htmlDirectory: 'hotspot' }],
        extraServers: [
          { name: 'srv-b', interface: 'bridge-guest', profile: 'other-profile' },
        ],
      });
      const service = await buildDirectService(router.client);

      // Without a client interface the choice would be arbitrary → refused.
      const err: any = await publishDirect(service, { applyToProfile: '' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('AMBIGUOUS_SERVER');
      expect(Array.isArray(err.getResponse?.().candidates)).toBe(true);
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);

      // With the client interface the intended server is selected explicitly.
      const res: any = await publishDirect(service, { applyToProfile: '', clientInterface: 'bridge-local' });
      expect(res.status).toBe('COMPLETED');
      expect(res.serverInterface).toBe('bridge-local');
      expect(res.profileUpdated).toBe('hsprof1');
    });

    it('should fail explicitly when the profile list cannot be read (ROUTER_READ_FAILED)', async () => {
      const router = makeDirectRouter({ failProfileRead: true });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: '' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('ROUTER_READ_FAILED');
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
    });

    it('should fail explicitly when the Hotspot server list cannot be read (ROUTER_READ_FAILED)', async () => {
      const router = makeDirectRouter({ failServerRead: true });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: '' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('ROUTER_READ_FAILED');
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);
    });

    // --- Staged verification: upload ≠ working portal ---

    it('should return staged verification with pageServedOverHttp=NOT_TESTED when no probe is bound', async () => {
      const router = makeDirectRouter({ profile: { name: 'hsprof1' } });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service, { applyToProfile: '' });

      expect(res.status).toBe('COMPLETED');
      expect(res.verification).toBeDefined();
      expect(res.verification.filesUploaded.status).toBe('PASS');
      expect(res.verification.filesVerifiedBySize.status).toBe('PASS');
      expect(res.verification.profileBoundToServer.status).toBe('PASS');
      expect(res.verification.htmlDirectorySwitch.status).toBe('PASS');
      // No probe bound ⇒ the page stage is honestly NOT tested, never a pass
      expect(res.verification.pageServedOverHttp.status).toBe('NOT_TESTED');
      expect(res.verification.captiveRedirect.status).toBe('NOT_TESTED');
      expect(res.verification.loginPageRendered.status).toBe('NOT_TESTED');
      expect(res.verification.authentication.status).toBe('NOT_TESTED');
      // The network slice is always present as its own stage (PASS, FAIL or
      // NOT_TESTED) — it is never folded into "profile bound to server".
      expect(res.verification.networkPreconditions).toBeDefined();
      expect(['PASS', 'FAIL', 'NOT_TESTED']).toContain(res.verification.networkPreconditions.status);
      expect(res.publishOutcome).not.toBe('FULLY_VERIFIED');
      expect(res.message).toContain('لم يُجرَ');
      expect(res.message).toContain('verification');
    });

    it('should label pageServedOverHttp=PASS when an injected probe proves the page is served', async () => {
      const router = makeDirectRouter({ profile: { name: 'hsprof1' } });
      const probe = {
        probe: jest.fn().mockResolvedValue({
          status: 'PASS' as const,
          url: 'http://10.5.50.1/login.html',
          detail: 'HTTP 200 with login form',
          vantage: 'saas' as const,
          evidence: {
            pageServedOverHttp: { status: 'PASS' as const, detail: 'HTTP 200 direct from the login URL' },
            captiveRedirect: { status: 'PASS' as const, detail: '302 -> http://login.sudafi.net/login.html' },
            loginPageRendered: { status: 'PASS' as const, detail: 'login form present' },
          },
        }),
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: { getClient: jest.fn().mockResolvedValue(router.client) } },
          { provide: HOTSPOT_PAGE_PROBE, useValue: probe },
        ],
      }).compile();
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });
      const service = module.get<PortalService>(PortalService);

      const res: any = await publishDirect(service, { applyToProfile: '' });

      expect(res.verification.pageServedOverHttp.status).toBe('PASS');
      expect(probe.probe).toHaveBeenCalled();
      // Authentication is still never claimed without a field test
      expect(res.verification.authentication.status).toBe('NOT_TESTED');
      // The three new independent stages are present and reported separately
      expect(res.verification.captiveRedirect.status).toBe('PASS');
      expect(res.verification.loginPageRendered.status).toBe('PASS');
      expect(res.verification.networkPreconditions).toBeDefined();
      // Even with everything proven except authentication, this is NOT
      // "fully operational" and the outcome says so.
      expect(res.publishOutcome).toBe('PARTIALLY_VERIFIED');
      expect(res.message).toContain('تقديم الصفحة عبر HTTP = ناجح');
      expect(res.message).toContain('اعتراض البوابة وإعادة التوجيه = ناجح');
    });

    it('a direct HTTP 200 alone must NOT be read as a captive redirect (independent stages)', async () => {
      const router = makeDirectRouter({ profile: { name: 'hsprof1' } });
      const probe = {
        probe: jest.fn().mockResolvedValue({
          status: 'PASS' as const,
          url: 'http://10.5.50.1/login.html',
          detail: 'HTTP 200 direct',
          vantage: 'saas' as const,
          evidence: {
            // The file IS served…
            pageServedOverHttp: { status: 'PASS' as const, detail: 'HTTP 200 direct from the login URL' },
            // …but an arbitrary URL was NOT intercepted.
            captiveRedirect: {
              status: 'FAIL' as const,
              detail: 'HTTP 200 from the random probe URL — no interception',
            },
            loginPageRendered: { status: 'PASS' as const, detail: 'login form present' },
          },
        }),
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: { getClient: jest.fn().mockResolvedValue(router.client) } },
          { provide: HOTSPOT_PAGE_PROBE, useValue: probe },
        ],
      }).compile();
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });
      const service = module.get<PortalService>(PortalService);

      const res: any = await publishDirect(service, { applyToProfile: '' });

      expect(res.verification.pageServedOverHttp.status).toBe('PASS');
      expect(res.verification.captiveRedirect.status).toBe('FAIL');
      expect(res.publishOutcome).not.toBe('FULLY_VERIFIED');
      expect(res.message).toContain('اعتراض البوابة وإعادة التوجيه = فشل');
    });

    it('should label pageServedOverHttp=FAIL when the probe shows no portal service (publish stays honest)', async () => {
      const router = makeDirectRouter({ profile: { name: 'hsprof1' } });
      const probe = {
        probe: jest.fn().mockResolvedValue({
          status: 'FAIL' as const,
          url: 'http://10.5.50.1/login.html',
          detail: 'ECONNREFUSED on port 80',
          vantage: 'saas' as const,
          evidence: {
            pageServedOverHttp: { status: 'FAIL' as const, detail: 'ECONNREFUSED on port 80' },
            captiveRedirect: { status: 'NOT_TESTED' as const, detail: 'unreachable from the SaaS vantage point' },
            loginPageRendered: { status: 'NOT_TESTED' as const, detail: 'unreachable from the SaaS vantage point' },
          },
        }),
      };
      const module: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: { getClient: jest.fn().mockResolvedValue(router.client) } },
          { provide: HOTSPOT_PAGE_PROBE, useValue: probe },
        ],
      }).compile();
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });
      const service = module.get<PortalService>(PortalService);

      const res: any = await publishDirect(service, { applyToProfile: '' });

      expect(res.status).toBe('COMPLETED');
      expect(res.verification.pageServedOverHttp.status).toBe('FAIL');
      // The redirect/render stages are independent: an unreachable probe does
      // not become a redirect failure and never a redirect pass.
      expect(res.verification.captiveRedirect.status).toBe('NOT_TESTED');
      expect(res.verification.loginPageRendered.status).toBe('NOT_TESTED');
      expect(res.publishOutcome).not.toBe('FULLY_VERIFIED');
      expect(res.message).toContain('فشل');
      expect(res.message).toContain('لا يعني أن البوابة تعمل بالكامل');
    });

    it('should fail closed when the content read-back differs from what was sent (size matches)', async () => {
      const router = makeDirectRouter({ contentsValue: 'tampered-payload' });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: 'hsprof1' }).catch((e) => e);
      expect(err.getResponse?.().code).toBe('PORTAL_CONTENT_MISMATCH');
      // The profile switch must never happen after a content mismatch
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('should report filesVerifiedByContent=PASS when RouterOS returns matching contents', async () => {
      const router = makeDirectRouter({ contentsValue: '<html><body>Portal</body></html>' });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service, { applyToProfile: 'hsprof1' });

      expect(res.verification.filesVerifiedByContent.status).toBe('PASS');
      expect(res.message).toContain('وتطابق المحتوى نصياً');
    });

    it('should report filesVerifiedByContent=NOT_TESTED when RouterOS exposes no contents attribute', async () => {
      const router = makeDirectRouter();
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service, { applyToProfile: 'hsprof1' });

      expect(res.verification.filesVerifiedByContent.status).toBe('NOT_TESTED');
      expect(res.message).not.toContain('وتطابق المحتوى نصياً');
    });

    it('should report every verification stage as NOT_TESTED while the command is only queued (PENDING)', async () => {
      // No MikrotikClientFactory in this module ⇒ agent path ⇒ PENDING.
      const templates = await portalService.listTemplates(mockTenantId);
      const res: any = await portalService.publishToRouter(mockTenantId, mockDeviceId, {
        templateId: templates[0].id,
        directoryName: 'hotspot',
      });

      expect(res.status).toBe('PENDING');
      expect(res.verification).toBeDefined();
      for (const stage of Object.values(res.verification) as Array<{ status: string }>) {
        if (stage && typeof stage === 'object' && 'status' in stage) {
          expect(stage.status).toBe('NOT_TESTED');
        }
      }
    });

    it('should compute exact MD5 matching Node crypto for high-byte (>=128) CHAP inputs', () => {
      const crypto = require('crypto');
      const md5Code = compilerService.compileMd5Js();
      const fn = new Function(`${md5Code}; return hexMD5;`)();

      const cases = [
        'abc',
        '\xD9sudafai-chap-proof\xD9\x8E\x30\xAC\xB2\xE6\x41\x8F\x61\x44\x24\xA7\x44\xEE\x16\x0E',
        '\xFF\x80\xFE\x01test',
      ];
      for (const input of cases) {
        const expected = crypto.createHash('md5').update(Buffer.from(input, 'latin1')).digest('hex');
        expect(fn(input)).toBe(expected);
      }
    });

    // --- P0/P1: html-directory-override, verified rollback, fail-closed size ---

    type DirectRouterOptions = {
      profile?: { id?: string; name?: string; htmlDirectory?: string; override?: string };
      /**
       * RouterOS `comment` on the profile rows. `null`/`''` simulates a LEGACY
       * resource created outside the app (ownership UNKNOWN) — the publish must
       * then require explicit approval instead of touching it silently.
       */
      profileComment?: string | null;
      existingFiles?: Record<string, number>;
      omitSizeFor?: string[];
      dropStagingWrites?: boolean;
      inflateWrites?: boolean;
      truncateWrites?: boolean;
      failSetForDir?: string;
      failRestoreSet?: boolean;
      verifyReadBackValue?: string;
      failRollbackRead?: boolean;
      rollbackReadBackValue?: string;
      spawnOverrideDirOnUpload?: string;
      /** Extra profiles made visible by `/ip/hotspot/profile/print`. */
      extraProfiles?: Array<{
        id?: string;
        name: string;
        htmlDirectory?: string;
        /** `null` simulates a legacy UNMARKED profile (ownership UNKNOWN). */
        comment?: string | null;
      }>;
      /** Profile the ENABLED Hotspot server is bound to (default: the profile under test). */
      serverProfile?: string;
      /** When true the only server present is DISABLED → NO_HOTSPOT_SERVER. */
      serverDisabled?: boolean;
      /** Extra enabled servers (ambiguity / multi-server scenarios). */
      extraServers?: Array<{ name?: string; interface?: string; profile: string }>;
      /** Simulate a failing `/ip/hotspot/print` → ROUTER_READ_FAILED. */
      failServerRead?: boolean;
      /** Simulate a failing `/ip/hotspot/profile/print` → ROUTER_READ_FAILED. */
      failProfileRead?: boolean;
      /** Returned as `contents` on `?name=` reads (content read-back stage). */
      contentsValue?: string;
    };

    /** Stateful fake RouterOS direct client for the unified publish path. */
    const makeDirectRouter = (opts: DirectRouterOptions = {}) => {
      const files = new Map<string, number>(Object.entries(opts.existingFiles ?? {}));
      const omitSize = new Set(opts.omitSizeFor ?? []);
      const profiles = [
        {
          id: opts.profile?.id ?? '*1',
          name: opts.profile?.name ?? 'hsprof1',
          htmlDirectory: opts.profile?.htmlDirectory ?? 'hotspot',
          override: opts.profile?.override ?? '',
        },
      ];
      const commands: (string | Buffer)[][] = [];
      let setCount = 0;
      let verifyPrintConsumed = false;
      let rollbackPrintConsumed = false;
      let seq = 0;
      const idByName = new Map<string, string>();
      const idFor = (name: string): string => {
        if (!idByName.has(name)) {
          seq += 1;
          idByName.set(name, `*f${seq}`);
        }
        return idByName.get(name)!;
      };
      const sizeAttrs = (name: string): Record<string, string> =>
        omitSize.has(name) ? {} : { size: String(files.get(name)) };
      const profileComment = opts.profileComment === undefined ? 'SudaFi-Profile' : opts.profileComment;
      const rows = (dirFor: (p: (typeof profiles)[number]) => string) =>
        profiles.map((p) => ({
          type: '!re',
          attributes: {
            '.id': p.id,
            name: p.name,
            'html-directory': dirFor(p),
            'html-directory-override': p.override,
            // The default mock router represents a device THIS app provisioned,
            // so its profiles carry our ownership marker (see hotspot-ownership).
            // Passing `profileComment: null` simulates a legacy, unmarked
            // resource whose ownership is UNKNOWN and must never be touched
            // without explicit operator approval.
            ...(profileComment ? { comment: profileComment } : {}),
          },
        }));

      const client = {
        connect: jest.fn().mockResolvedValue(undefined),
        executeCommand: jest.fn(async (cmd: (string | Buffer)[]) => {
          commands.push(cmd);
          const c = String(cmd[0]);
          const args = cmd.slice(1).map((w) => (Buffer.isBuffer(w) ? '<buffer>' : String(w)));

          if (c === '/file/print') {
            const nameArg = args.find((a) => a.startsWith('?name='));
            if (nameArg) {
              const name = nameArg.slice('?name='.length);
              if (!files.has(name)) return [];
              return [
                {
                  type: '!re',
                  attributes: {
                    '.id': idFor(name),
                    name,
                    ...sizeAttrs(name),
                    ...(opts.contentsValue !== undefined ? { contents: opts.contentsValue } : {}),
                  },
                },
              ];
            }
            return Array.from(files.keys()).map((name) => ({
              type: '!re',
              attributes: { '.id': idFor(name), name, ...sizeAttrs(name) },
            }));
          }

          if (c === '/file/add' || c === '/file/set') {
            const nameArg = args.find((a) => a.startsWith('=name='));
            const idArg = args.find((a) => a.startsWith('=.id='));
            const contentsWord = cmd.find(
              (w) => !Buffer.isBuffer(w) && String(w).startsWith('=contents='),
            ) as string | undefined;
            const contentsBuf = cmd.find((w) => Buffer.isBuffer(w)) as Buffer | undefined;
            let byteLen = 0;
            if (contentsBuf) {
              byteLen = contentsBuf.length - '=contents='.length;
            } else if (contentsWord) {
              byteLen = Buffer.byteLength(contentsWord.slice('=contents='.length), 'utf8');
            }
            if (opts.truncateWrites) byteLen = Math.max(0, byteLen - 20);
            if (opts.inflateWrites) byteLen += 20;
            let name: string | undefined;
            if (nameArg) {
              name = nameArg.slice('=name='.length);
            } else if (idArg) {
              const id = idArg.slice('=.id='.length);
              name = Array.from(idByName.entries()).find(([, v]) => v === id)?.[0];
            }
            if (name) {
              const isStaging = name.includes('-staging/');
              if (!(opts.dropStagingWrites && isStaging)) {
                idFor(name);
                files.set(name, byteLen);
                // Concurrent change: a file appears under the override
                // directory during upload (the pre-upload gate could not see it).
                const spawn = opts.spawnOverrideDirOnUpload;
                if (spawn && c === '/file/add' && !files.has(`${spawn}/index.html`)) {
                  idFor(`${spawn}/index.html`);
                  files.set(`${spawn}/index.html`, 10);
                }
              }
            }
            return [{ type: '!done' }];
          }

          if (c === '/ip/hotspot/profile/print') {
            if (opts.failProfileRead) throw new Error('profile list read failed');
            // Read AFTER a restore attempt (2nd profile/set).
            if (setCount >= 2 && !rollbackPrintConsumed) {
              rollbackPrintConsumed = true;
              if (opts.failRollbackRead) throw new Error('profile read failed after restore');
              const rb = opts.rollbackReadBackValue;
              return rows((p) => rb ?? p.htmlDirectory);
            }
            // Read-after-write verification print (after the 1st profile/set).
            if (setCount >= 1 && !verifyPrintConsumed) {
              verifyPrintConsumed = true;
              const v = opts.verifyReadBackValue;
              return rows((p) => v ?? p.htmlDirectory);
            }
            return [
              ...rows((p) => p.htmlDirectory),
              ...(opts.extraProfiles ?? []).map((p) => ({
                type: '!re',
                attributes: {
                  '.id': p.id ?? '*x',
                  name: p.name,
                  'html-directory': p.htmlDirectory ?? 'hotspot',
                  'html-directory-override': '',
                  ...(p.comment === null
                    ? {}
                    : { comment: p.comment ?? 'SudaFi-Profile' }),
                },
              })),
            ];
          }

          if (c === '/ip/hotspot/profile/set') {
            setCount += 1;
            const idArg = args.find((a) => a.startsWith('=.id='));
            const dirArg = args.find((a) => a.startsWith('=html-directory='));
            const dirValue = dirArg ? dirArg.slice('=html-directory='.length) : undefined;
            if (opts.failSetForDir !== undefined && dirValue === opts.failSetForDir) {
              return [
                { type: '!trap', attributes: { message: `cannot set html-directory to ${dirValue}` } },
              ];
            }
            if (opts.failRestoreSet && setCount >= 2) {
              return [{ type: '!trap', attributes: { message: 'restore command rejected' } }];
            }
            if (idArg && dirValue !== undefined) {
              const p = profiles.find((x) => x.id === idArg.slice('=.id='.length));
              if (p) p.htmlDirectory = dirValue;
            }
            return [{ type: '!done' }];
          }

          if (c === '/ip/hotspot/print') {
            if (opts.failServerRead) throw new Error('hotspot server list read failed');
            const bound = opts.serverProfile ?? profiles[0].name;
            if (opts.serverDisabled) {
              // Present but DISABLED: the resolver must ignore it and refuse
              // to publish (a disabled server never serves the login page).
              return [
                {
                  type: '!re',
                  attributes: { '.id': '*s1', name: 'hs-sudafi', interface: 'bridge-local', profile: bound, disabled: 'yes' },
                },
              ];
            }
            const servers = [
              {
                type: '!re',
                attributes: { '.id': '*s1', name: 'hs-sudafi', interface: 'bridge-local', profile: bound },
              },
            ];
            const extras = (opts.extraServers ?? []).map((s, i) => ({
              type: '!re',
              attributes: {
                '.id': `*x${i + 1}`,
                name: s.name ?? `extra-${i + 1}`,
                interface: s.interface ?? `ether-x${i + 1}`,
                profile: s.profile,
              },
            }));
            return [...servers, ...extras];
          }

          return [{ type: '!done' }];
        }),
      };

      return { client, commands, profiles };
    };

    const buildDirectService = async (client: any): Promise<PortalService> => {
      const mockFactory: any = { getClient: jest.fn().mockResolvedValue(client) };
      devicesService.findById.mockResolvedValue({
        id: mockDeviceId,
        name: 'CCR Router',
        passwordEncrypted: 'enc-pass',
      });
      const testModule: TestingModule = await Test.createTestingModule({
        providers: [
          PortalService,
          PortalCompilerService,
          { provide: DevicesService, useValue: devicesService },
          { provide: AgentService, useValue: agentService },
          { provide: MikrotikClientFactory, useValue: mockFactory },
        ],
      }).compile();
      return testModule.get<PortalService>(PortalService);
    };

    const publishDirect = (service: PortalService, extra: Record<string, unknown> = {}) =>
      service.publishToRouter(mockTenantId, mockDeviceId, {
        directoryName: 'hotspot',
        files: [{ name: 'login.html', content: '<html><body>Portal</body></html>' }],
        applyToProfile: 'hsprof1',
        overwriteConfirmed: true,
        ...extra,
      } as any);

    // --- SMART LEGACY RECONCILIATION: publish-path safety gates (AC-01..AC-25) ---
    // Every command the mock router received is asserted. Nothing here ever
    // talks to a real router: `makeDirectRouter` is an in-memory fake.

    const FORBIDDEN_ROUTER_COMMANDS = [
      '/ip/hotspot/remove',
      '/ip/hotspot/profile/remove',
      '/ip/hotspot/user/remove',
      '/ip/hotspot/user/profile/remove',
      '/interface/remove',
      '/ip/pool/remove',
      '/ip/dhcp-server/remove',
      '/ip/firewall/nat/remove',
      '/ip/firewall/filter/remove',
      '/ip/route/remove',
      '/system/reset-configuration',
      '/system/reboot',
    ];

    const commandHeads = (commands: (string | Buffer)[][]) => commands.map((c) => String(c[0]));

    /** Commands that could change router state — must never appear on a refusal. */
    const WRITE_COMMANDS = [
      '/file/add',
      '/file/set',
      '/file/remove',
      '/ip/hotspot/add',
      '/ip/hotspot/set',
      '/ip/hotspot/remove',
      '/ip/hotspot/enable',
      '/ip/hotspot/disable',
      '/ip/hotspot/profile/add',
      '/ip/hotspot/profile/set',
      '/ip/hotspot/profile/remove',
      '/ip/hotspot/user/add',
      '/ip/hotspot/user/set',
      '/ip/hotspot/user/remove',
      '/ip/hotspot/user/profile/add',
      '/ip/hotspot/user/profile/set',
      '/interface/set',
      '/interface/remove',
      '/ip/pool/set',
      '/ip/pool/remove',
      '/ip/dhcp-server/set',
      '/ip/dhcp-server/remove',
      '/ip/firewall/nat/set',
      '/ip/firewall/nat/remove',
      '/ip/firewall/filter/set',
      '/ip/firewall/filter/remove',
      '/ip/route/set',
      '/ip/route/remove',
      '/system/reset-configuration',
      '/system/reboot',
    ];

    const expectNoForbiddenCommands = (commands: (string | Buffer)[][]) => {
      const heads = commandHeads(commands);
      for (const forbidden of FORBIDDEN_ROUTER_COMMANDS) {
        expect(heads).not.toContain(forbidden);
      }
      expect(heads.filter((h) => /remove$|reset-configuration|reboot/.test(h))).toEqual([]);
    };

    const expectZeroWrites = (commands: (string | Buffer)[][]) => {
      const heads = commandHeads(commands);
      const writes = heads.filter((h) => WRITE_COMMANDS.includes(h));
      expect(writes).toEqual([]);
    };

    const expectNoSensitiveWrites = (commands: (string | Buffer)[][]) => {
      const sensitive =
        /^=(interface|profile|address-pool|hotspot-address|dns-name|mac-cookie|use-radius|disabled|address|pool|loopback|in-interface|out-interface|dst-address|gateway)=/;
      for (const cmd of commands) {
        for (const word of cmd.slice(1)) {
          expect(String(word)).not.toMatch(sensitive);
        }
      }
    };

    it('AC-20: an UNKNOWN-owned profile + html-directory change stops BEFORE any write', async () => {
      const router = makeDirectRouter({
        profile: { htmlDirectory: 'hotspot', override: '' },
        profileComment: null,
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      const res = err.getResponse?.();

      expect(res.code).toBe('TARGET_SELECTION_REQUIRED');
      expect(res.plan.action).toBe('REQUIRE_USER_SELECTION');
      expect(res.plan.reason).toBe('UNKNOWN_OWNERSHIP_HTML_DIRECTORY_CHANGE');
      expect(res.plan.updates).toEqual([]);
      expect(res.plan.authorization).toBe('NONE');
      expect(res.plan.requiresUserSelection).toBe(true);
      expect(res.ownership).toBe('UNKNOWN');
      expect(typeof res.ownershipReason).toBe('string');
      expect(res.ownershipReason.length).toBeGreaterThan(10);
      expect(res.profileName).toBe('hsprof1');
      expect(res.candidates).toHaveLength(1);

      // The refusal happens BEFORE the upload: only reads were issued.
      expectZeroWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('AC-21: explicit approval BOUND to the exact context allows ONLY the html-directory write', async () => {
      const router = makeDirectRouter({
        profile: { htmlDirectory: 'hotspot', override: '' },
        profileComment: null,
        // A second UNKNOWN resource on the SAME router: an approval granted
        // for hsprof1 must never reach it.
        extraProfiles: [
          { id: '*2', name: 'legacy-unmarked', htmlDirectory: 'hotspot', comment: null },
        ],
      });
      const service = await buildDirectService(router.client);

      // Step 1 — the approval flag ALONE (no context binding) is refused and
      // the response carries the authoritative binding to echo back.
      const refusal: any = await publishDirect(service, { htmlDirectoryConfirmed: true }).catch(
        (e) => e,
      );
      const refusalRes = refusal.getResponse?.();
      expect(refusalRes.code).toBe('TARGET_SELECTION_REQUIRED');
      expect(refusalRes.plan.reason).toBe('APPROVAL_BINDING_MISSING');
      expect(refusalRes.plan.approvalBindingMismatch).toBe('MISSING');
      expect(refusalRes.plan.updates).toEqual([]);
      expectZeroWrites(router.commands);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');

      const binding = refusalRes.plan.approvalBinding;
      expect(binding).toBeTruthy();
      expect(Object.keys(binding).sort()).toEqual(
        [
          'currentHtmlDirectory',
          'desiredHtmlDirectory',
          'deviceId',
          'profileId',
          'profileName',
          'routerIdentity',
          'serverId',
          'serverName',
          'tenantId',
        ].sort(),
      );

      // Step 2 — echo the binding unchanged: the write goes through and it is
      // the html-directory switch on THAT target alone.
      const res: any = await publishDirect(service, {
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: binding,
      });

      expect(res.status).toBe('COMPLETED');
      expect(res.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
      expect(router.profiles[0].htmlDirectory).toBe('hotspot-staging');

      // Exactly ONE settings write, and it is the html-directory switch alone
      // on the APPROVED target — no other profile/resource is ever mentioned.
      const sets = router.commands.filter((c) => String(c[0]) === '/ip/hotspot/profile/set');
      expect(sets).toHaveLength(1);
      expect(sets[0]).toEqual([
        '/ip/hotspot/profile/set',
        '=.id=*1',
        '=html-directory=hotspot-staging',
      ]);
      expect(
        router.commands.some((c) =>
          c.slice(1).some((w) => String(w).includes('legacy-unmarked') || String(w).includes('=*2')),
        ),
      ).toBe(false);
      expectNoSensitiveWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
    });

    it('AC-26..AC-33 (integration): ANY drifted field of the approval binding voids it — zero writes', async () => {
      const drifts: Array<[string, Record<string, string>]> = [
        ['desiredHtmlDirectory', { desiredHtmlDirectory: 'another-staging' }],
        ['profileName', { profileName: 'another-profile' }],
        ['profileId', { profileId: '*9' }],
        ['serverId', { serverId: '*s9' }],
        ['serverName', { serverName: 'another-server' }],
        ['currentHtmlDirectory', { currentHtmlDirectory: 'legacy-dir' }],
        ['routerIdentity', { routerIdentity: '10.99.88.77' }],
        ['tenantId', { tenantId: 'another-tenant' }],
        ['deviceId', { deviceId: 'another-device' }],
      ];

      for (const [field, patch] of drifts) {
        const router = makeDirectRouter({
          profile: { htmlDirectory: 'hotspot', override: '' },
          profileComment: null,
        });
        const service = await buildDirectService(router.client);

        // Capture the authoritative binding from the first refusal.
        const first: any = await publishDirect(service, { htmlDirectoryConfirmed: true }).catch(
          (e) => e,
        );
        const binding = first.getResponse?.().plan.approvalBinding;
        expect(binding).toBeTruthy();

        // Replay the approval with ONE field drifted (stale/reused consent).
        const err: any = await publishDirect(service, {
          htmlDirectoryConfirmed: true,
          htmlDirectoryApproval: { ...binding, ...patch },
        }).catch((e) => e);
        const res = err.getResponse?.();

        // The drift field is named so the operator knows what changed.
        expect(res.code).toBe('TARGET_SELECTION_REQUIRED');
        expect(res.plan.reason).toBe('APPROVAL_BINDING_MISMATCH');
        expect(res.plan.approvalBindingMismatch).toBe(field);
        expect(res.plan.updates).toEqual([]);
        expectZeroWrites(router.commands);
        expect(router.profiles[0].htmlDirectory).toBe('hotspot');
        expectNoForbiddenCommands(router.commands);
      }
    });

    it('AC-27 (integration): reusing an approval on ANOTHER target is refused — other UNKNOWN resources untouched', async () => {
      const router = makeDirectRouter({
        profile: { htmlDirectory: 'hotspot', override: '' },
        profileComment: null,
        // A second LEGACY (unmarked) profile — another UNKNOWN resource that
        // must never be modified by an approval granted for the first one.
        extraProfiles: [{ id: '*2', name: 'legacy-unmarked', htmlDirectory: 'hotspot', comment: null }],
      });
      const service = await buildDirectService(router.client);

      // Approval granted for hsprof1 (the resolved target).
      const first: any = await publishDirect(service, { htmlDirectoryConfirmed: true }).catch(
        (e) => e,
      );
      const binding = first.getResponse?.().plan.approvalBinding;
      expect(binding.profileName).toBe('hsprof1');

      // Replay it as if it had been granted for the OTHER profile instead.
      const err: any = await publishDirect(service, {
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: { ...binding, profileName: 'legacy-unmarked', profileId: '*2' },
      }).catch((e) => e);
      const res = err.getResponse?.();

      expect(res.code).toBe('TARGET_SELECTION_REQUIRED');
      expect(res.plan.reason).toBe('APPROVAL_BINDING_MISMATCH');
      expect(res.plan.approvalBindingMismatch).toBe('profileName');
      // ZERO writes at all: nothing on the router changed — neither the
      // approved target nor the other UNKNOWN resource.
      expectZeroWrites(router.commands);
      expect(
        router.commands.some((c) =>
          c.slice(1).some((w) => String(w).includes('legacy-unmarked') || String(w).includes('=*2')),
        ),
      ).toBe(false);
      expect(router.profiles.find((p) => p.id === '*1')!.htmlDirectory).toBe('hotspot');
    });

    it('AC-19: a provably-owned profile (marker comment) is updated WITHOUT approval', async () => {
      const router = makeDirectRouter({ profile: { htmlDirectory: 'hotspot', override: '' } });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service);

      expect(res.status).toBe('COMPLETED');
      const sets = router.commands.filter((c) => String(c[0]) === '/ip/hotspot/profile/set');
      expect(sets).toHaveLength(1);
      expect(sets[0]).toEqual([
        '/ip/hotspot/profile/set',
        '=.id=*1',
        '=html-directory=hotspot-staging',
      ]);
      expectNoSensitiveWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
    });

    it('AC-18: when html-directory already matches, the publish changes NOTHING (idempotent re-assert only)', async () => {
      const router = makeDirectRouter({
        profile: { htmlDirectory: 'hotspot-staging', override: '' },
        profileComment: null,
      });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service);

      expect(res.status).toBe('COMPLETED');
      // The directory on the router is untouched: still the same value.
      expect(router.profiles[0].htmlDirectory).toBe('hotspot-staging');
      // At most one idempotent re-assert of the SAME value — never a switch
      // to a different directory, and no other Hotspot settings write.
      for (const set of router.commands.filter((c) => String(c[0]) === '/ip/hotspot/profile/set')) {
        expect(set).toEqual([
          '/ip/hotspot/profile/set',
          '=.id=*1',
          '=html-directory=hotspot-staging',
        ]);
      }
      expectNoSensitiveWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
    });

    it('AC-13: two enabled servers on different profiles are refused — never a first-record pick', async () => {
      const router = makeDirectRouter({
        extraProfiles: [{ name: 'hsp-legacy', htmlDirectory: 'hotspot' }],
        extraServers: [{ name: 'hs-legacy', interface: 'ether2', profile: 'hsp-legacy' }],
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, { applyToProfile: '' }).catch((e) => e);

      expect(err.getResponse?.().code).toBe('AMBIGUOUS_SERVER');
      expect(err.getResponse?.().candidates).toHaveLength(2);
      expectZeroWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('AC-15: an explicit applyToServer hint (the dialog answer) resolves the same ambiguity', async () => {
      const router = makeDirectRouter({
        extraProfiles: [{ name: 'hsp-legacy', htmlDirectory: 'hotspot' }],
        extraServers: [{ name: 'hs-legacy', interface: 'ether2', profile: 'hsp-legacy' }],
      });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service, {
        applyToProfile: '',
        applyToServer: 'hs-sudafi',
      });

      expect(res.status).toBe('COMPLETED');
      expect(res.profileResolution).toBe('bound-server');
      expect(router.profiles[0].htmlDirectory).toBe('hotspot-staging');
      // The hinted server is the one bound to the profile we switched.
      const sets = router.commands.filter((c) => String(c[0]) === '/ip/hotspot/profile/set');
      expect(sets).toHaveLength(1);
      expectNoForbiddenCommands(router.commands);
    });

    it('AC-08: a failed profile read is never bypassed — zero writes even with a bound approval', async () => {
      const router = makeDirectRouter({ failProfileRead: true });
      const service = await buildDirectService(router.client);

      // A context-PERFECT looking binding: still worthless — Discovery runs
      // first and a failed read blocks unconditionally.
      const err: any = await publishDirect(service, {
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: {
          routerIdentity: '',
          tenantId: mockTenantId,
          deviceId: mockDeviceId,
          serverId: '*s1',
          serverName: 'hs-sudafi',
          profileName: 'hsprof1',
          profileId: '*1',
          currentHtmlDirectory: 'hotspot',
          desiredHtmlDirectory: 'hotspot-staging',
        },
      }).catch((e) => e);

      expect(err.getResponse?.().code).toBe('ROUTER_READ_FAILED');
      expectZeroWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
    });

    it('AC-09: no enabled Hotspot server is never bypassed — zero writes even with a bound approval', async () => {
      const router = makeDirectRouter({ serverDisabled: true });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service, {
        htmlDirectoryConfirmed: true,
        htmlDirectoryApproval: {
          routerIdentity: '',
          tenantId: mockTenantId,
          deviceId: mockDeviceId,
          serverId: '*s1',
          serverName: 'hs-sudafi',
          profileName: 'hsprof1',
          profileId: '*1',
          currentHtmlDirectory: 'hotspot',
          desiredHtmlDirectory: 'hotspot-staging',
        },
      }).catch((e) => e);

      expect(err.getResponse?.().code).toBe('NO_HOTSPOT_SERVER');
      expectZeroWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
    });

    it('gate order: an active html-directory-override still wins over the selection dialog', async () => {
      const router = makeDirectRouter({
        profile: { htmlDirectory: 'hotspot', override: 'custom-portal' },
        profileComment: null,
        existingFiles: { 'custom-portal/index.html': 10 },
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);

      expect(err.getResponse?.().code).toBe('HTML_DIRECTORY_OVERRIDE_ACTIVE');
      expect(err.getResponse?.().code).not.toBe('TARGET_SELECTION_REQUIRED');
      expectZeroWrites(router.commands);
      expectNoForbiddenCommands(router.commands);
    });

    it('AC-24: a successful publish never emits a destructive or sensitive RouterOS command', async () => {
      const router = makeDirectRouter({ profile: { htmlDirectory: 'hotspot', override: '' } });
      const service = await buildDirectService(router.client);

      await publishDirect(service);

      expectNoForbiddenCommands(router.commands);
      expectNoSensitiveWrites(router.commands);
      // The ONLY Hotspot settings write is the html-directory activation
      // (reads such as /ip/hotspot/print and /ip/hotspot/profile/print are
      // expected and harmless).
      const hotspotWrites = commandHeads(router.commands).filter(
        (h) => WRITE_COMMANDS.includes(h) && h.startsWith('/ip/hotspot/'),
      );
      expect(hotspotWrites).toEqual(['/ip/hotspot/profile/set']);
      // Servers and interfaces were only ever READ, never modified.
      expect(commandHeads(router.commands)).toContain('/ip/hotspot/print');
      expect(commandHeads(router.commands)).not.toContain('/ip/hotspot/set');
      expect(commandHeads(router.commands)).not.toContain('/interface/set');
    });

    it('should publish when html-directory-override is empty and return the unified result fields', async () => {
      const router = makeDirectRouter({ profile: { override: '' } });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service);

      expect(res.status).toBe('COMPLETED');
      expect(res.profileResolution).toBe('requested');
      expect(res.profileSwitchVerified).toBe(true);
      expect(res.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
      expect(res.originalHtmlDirectory).toBe('hotspot');
      expect(res.originalHtmlDirectoryOverride).toBe('');
      expect(res.rollbackAttempted).toBe(false);
      expect(res.rollbackVerified).toBe(false);
      const expected = Buffer.byteLength('<html><body>Portal</body></html>', 'utf8');
      expect(res.loginHtmlExpectedBytes).toBe(expected);
      expect(res.loginHtmlVerifiedBytes).toBe(expected);
      expect(res.filesVerified).toEqual(['login.html']);
    });

    it('should refuse to publish when html-directory-override points to an existing directory', async () => {
      const router = makeDirectRouter({
        profile: { override: 'custom-portal' },
        existingFiles: { 'custom-portal/index.html': 10 },
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      expect(err.getResponse?.().code).toBe('HTML_DIRECTORY_OVERRIDE_ACTIVE');
      expect(err.message).toContain('html-directory-override');

      // Nothing was uploaded and no setting was touched
      expect(router.commands.some((c) => c[0] === '/file/add')).toBe(false);
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
      expect(router.profiles[0].override).toBe('custom-portal');
    });

    it('should publish when html-directory-override points to a missing directory and keep the override untouched', async () => {
      const router = makeDirectRouter({ profile: { override: 'ghost-dir' } });
      const service = await buildDirectService(router.client);

      const res: any = await publishDirect(service);

      expect(res.status).toBe('COMPLETED');
      expect(res.originalHtmlDirectoryOverride).toBe('ghost-dir');
      expect(res.profileUpdatedHtmlDirectory).toBe('hotspot-staging');
      expect(router.profiles[0].htmlDirectory).toBe('hotspot-staging');
      expect(router.profiles[0].override).toBe('ghost-dir');
    });

    it('should verify the ACTUAL served directory at read-back and roll back when an override wins', async () => {
      // The override directory does not exist at the pre-upload gate, but a
      // file appears under it during upload — the effective served directory
      // check must catch it instead of declaring success.
      const router = makeDirectRouter({
        profile: { override: 'later-dir' },
        spawnOverrideDirOnUpload: 'later-dir',
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      expect(err.getResponse?.().code).toBe('PROFILE_SWITCH_FAILED');
      expect(err.message).toContain('المجلد الفعلي الذي سيقدمه Hotspot');
      const body = err.getResponse();
      expect(body.rollbackAttempted).toBe(true);
      expect(body.rollbackVerified).toBe(true);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
      expect(router.profiles[0].override).toBe('later-dir');
    });

    it('should fail the switch, restore the original directory and prove it with a read-back', async () => {
      const router = makeDirectRouter({ failSetForDir: 'hotspot-staging' });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      expect(err.getResponse?.().code).toBe('PROFILE_SWITCH_FAILED');
      expect(err.message).toContain('تمت استعادة الإعداد الأصلي');
      const body = err.getResponse();
      expect(body.rollbackAttempted).toBe(true);
      expect(body.rollbackVerified).toBe(true);
      expect(body.originalHtmlDirectory).toBe('hotspot');

      const restoreIdx = router.commands.findIndex(
        (c) => c[0] === '/ip/hotspot/profile/set' && c.includes('=html-directory=hotspot'),
      );
      expect(restoreIdx).toBeGreaterThan(-1);
      const readAfterRestore = router.commands.findIndex(
        (c, i) => i > restoreIdx && c[0] === '/ip/hotspot/profile/print',
      );
      expect(readAfterRestore).toBeGreaterThan(restoreIdx);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('should report rollbackVerified=false when the restore command itself fails', async () => {
      const router = makeDirectRouter({
        verifyReadBackValue: 'wrong-dir',
        failRestoreSet: true,
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      const body = err.getResponse();
      expect(body.code).toBe('PROFILE_SWITCH_FAILED');
      expect(body.rollbackAttempted).toBe(true);
      expect(body.rollbackVerified).toBe(false);
      expect(err.message).toContain('rollbackVerified=false');
      // The router stayed on the staging value — the failure is NOT hidden
      expect(router.profiles[0].htmlDirectory).toBe('hotspot-staging');
    });

    it('should report rollbackVerified=false when the read after a successful restore fails', async () => {
      const router = makeDirectRouter({
        verifyReadBackValue: 'wrong-dir',
        failRollbackRead: true,
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      const body = err.getResponse();
      expect(body.rollbackAttempted).toBe(true);
      expect(body.rollbackVerified).toBe(false);
      expect(err.message).toContain('profile read failed after restore');
      // The restore command ran, but no restore success is claimed without a read
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('should report rollbackVerified=false when the value read after restore does not match the original', async () => {
      const router = makeDirectRouter({
        verifyReadBackValue: 'wrong-dir',
        rollbackReadBackValue: 'stale-value',
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      const body = err.getResponse();
      expect(body.rollbackAttempted).toBe(true);
      expect(body.rollbackVerified).toBe(false);
      expect(err.message).toContain('لا تطابق القيمة الأصلية');
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('should fail verification when RouterOS omits the size attribute (existence alone is not a pass)', async () => {
      const router = makeDirectRouter({ omitSizeFor: ['hotspot-staging/login.html'] });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      expect(err.getResponse?.().code).toBe('PORTAL_FILE_SIZE_MISSING');
      // No verification pass => the profile switch never happens and no
      // success result (status COMPLETED) can be produced.
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('should never accept a root file with the same basename instead of the staging file', async () => {
      const router = makeDirectRouter({
        dropStagingWrites: true,
        // Root file with the EXACT expected bytes: the old basename fallback
        // would have accepted it; the full-path rule must reject it.
        existingFiles: {
          'login.html': Buffer.byteLength('<html><body>Portal</body></html>', 'utf8'),
        },
      });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      expect(err.getResponse?.().code).toBe('PORTAL_FILE_NOT_FOUND_IN_TARGET_DIR');
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });

    it('should reject when the stored size differs from the bytes sent (larger than expected)', async () => {
      const router = makeDirectRouter({ inflateWrites: true });
      const service = await buildDirectService(router.client);

      const err: any = await publishDirect(service).catch((e) => e);
      expect(err.message).toContain('حجم غير مطابق');
      expect(router.commands.some((c) => c[0] === '/ip/hotspot/profile/set')).toBe(false);
      expect(router.profiles[0].htmlDirectory).toBe('hotspot');
    });
  });
});

