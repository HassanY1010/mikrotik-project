import {
  Injectable,
  NotFoundException,
  ForbiddenException,
  BadRequestException,
  ConflictException,
  BadGatewayException,
  Logger,
  Optional,
} from '@nestjs/common';
import { v4 as uuidv4 } from 'uuid';
import { DevicesService } from '../devices/devices.service';
import { AgentService } from '../agent/agent.service';
import { PortalCompilerService } from './portal-compiler.service';
import { MikrotikClientFactory } from '../../core/mikrotik/mikrotik-client.factory';
import {
  CreatePortalTemplateDto,
  UpdatePortalTemplateDto,
  PublishPortalDto,
} from './dto';
import {
  HotspotPortalConfig,
  HotspotPortalThemePreset,
  HotspotPortalLoginMethod,
  AgentCommandType,
  HotspotPortalFile,
  HotspotInspectionResult,
  PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES,
} from '@mikrotik-saas/shared-types';

@Injectable()
export class PortalService {
  private readonly logger = new Logger(PortalService.name);

  // High-performance thread-safe multi-tenant template storage (resilient against pending DB migrations)
  private readonly tenantTemplates = new Map<string, Map<string, HotspotPortalConfig>>();

  constructor(
    private readonly devicesService: DevicesService,
    private readonly agentService: AgentService,
    private readonly compilerService: PortalCompilerService,
    @Optional() private readonly mikrotikClientFactory?: MikrotikClientFactory,
  ) {}

  private isPrivateHost(host?: string): boolean {
    if (!host) return false;
    const clean = host.trim().toLowerCase();
    if (clean === 'localhost' || clean === '127.0.0.1' || clean === '::1') return true;
    if (clean.startsWith('10.') || clean.startsWith('192.168.')) return true;
    if (clean.startsWith('172.')) {
      const parts = clean.split('.');
      const second = parseInt(parts[1], 10);
      if (!isNaN(second) && second >= 16 && second <= 31) return true;
    }
    return false;
  }

  /**
   * Built-in designer presets ready for immediate use.
   */
  getPresetConfigs(): Record<HotspotPortalThemePreset, Partial<HotspotPortalConfig>> {
    return {
      [HotspotPortalThemePreset.MODERN_DARK]: {
        name: 'الوضع الداكن العصري (Modern Dark)',
        themePreset: HotspotPortalThemePreset.MODERN_DARK,
        networkName: 'شبكة ستارلينك السريعة',
        title: 'مرحباً بكم في شبكتنا',
        subtitle: 'أدخل كود كرت الإنترنت للاتصال الفوري فائق السرعة',
        primaryColor: '#0EA5E9',
        accentColor: '#10B981',
        backgroundColor: '#0F172A',
        cardColor: '#1E293B',
        textColor: '#F8FAFC',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: true,
        footerText: 'مدعوم بواسطة منصة SudaFi',
      },
      [HotspotPortalThemePreset.STARLINK_CYAN]: {
        name: 'أزرق ستارلينك الفضائي (Starlink Cyan)',
        themePreset: HotspotPortalThemePreset.STARLINK_CYAN,
        networkName: 'Starlink High-Speed Network',
        title: 'بوابة الاتصال بالإنترنت',
        subtitle: 'اتصال فضائي مباشر عبر أقمار Starlink',
        primaryColor: '#06B6D4',
        accentColor: '#3B82F6',
        backgroundColor: '#0B132B',
        cardColor: '#1C2541',
        textColor: '#F1F5F9',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: true,
        footerText: 'Powered by Starlink & SudaFi',
      },
      [HotspotPortalThemePreset.SUNSET_ORANGE]: {
        name: 'غروب الشمس الذهبي (Sunset Gold)',
        themePreset: HotspotPortalThemePreset.SUNSET_ORANGE,
        networkName: 'شبكة الأفق الذهبية',
        title: 'سجل دخولك الآن',
        subtitle: 'إنترنت غير محدود بأفضل استقرار وسرعة',
        primaryColor: '#F59E0B',
        accentColor: '#EF4444',
        backgroundColor: '#18181B',
        cardColor: '#27272A',
        textColor: '#FAFAFA',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: true,
        footerText: 'شبكة الإنترنت المعتمدة — SudaFi',
      },
      [HotspotPortalThemePreset.MINIMAL_LIGHT]: {
        name: 'النمط الأبيض الهادئ (Minimal Clean)',
        themePreset: HotspotPortalThemePreset.MINIMAL_LIGHT,
        networkName: 'شبكة المدينة للإنترنت',
        title: 'أهلاً بك',
        subtitle: 'أدخل رقم الكرت لبدء التصفح',
        primaryColor: '#2563EB',
        accentColor: '#10B981',
        backgroundColor: '#F8FAFC',
        cardColor: '#FFFFFF',
        textColor: '#0F172A',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: false,
        footerText: 'جميع الحقوق محفوظة © SudaFi',
      },
    };
  }

  private getTenantStore(tenantId: string): Map<string, HotspotPortalConfig> {
    if (!this.tenantTemplates.has(tenantId)) {
      const store = new Map<string, HotspotPortalConfig>();
      // Initialize with default Modern Dark preset for this tenant
      const defaultId = `default-${tenantId.slice(0, 8)}`;
      const preset = this.getPresetConfigs()[HotspotPortalThemePreset.MODERN_DARK];
      const now = new Date().toISOString();
      store.set(defaultId, {
        id: defaultId,
        tenantId,
        name: preset.name || 'القالب الافتراضي',
        themePreset: HotspotPortalThemePreset.MODERN_DARK,
        networkName: preset.networkName || 'شبكة الإنترنت',
        title: preset.title || 'مرحباً بكم في شبكتنا',
        subtitle: preset.subtitle || 'أدخل كود الكرت للاتصال الفوري',
        logoUrl: null,
        primaryColor: preset.primaryColor || '#0EA5E9',
        accentColor: preset.accentColor || '#10B981',
        backgroundColor: preset.backgroundColor || '#0F172A',
        cardColor: preset.cardColor || '#1E293B',
        textColor: preset.textColor || '#F8FAFC',
        loginMethod: HotspotPortalLoginMethod.VOUCHER,
        showRemainingTime: true,
        contactPhone: null,
        termsText: null,
        footerText: preset.footerText || 'مدعوم بواسطة منصة SudaFi',
        customCss: null,
        isDefault: true,
        publishedDeviceId: null,
        lastPublishedAt: null,
        syncStatus: 'DRAFT',
        syncError: null,
        createdAt: now,
        updatedAt: now,
      });
      this.tenantTemplates.set(tenantId, store);
    }
    return this.tenantTemplates.get(tenantId)!;
  }

  /**
   * Lists all portal templates belonging to the tenant.
   */
  async listTemplates(tenantId: string): Promise<HotspotPortalConfig[]> {
    if (!tenantId) {
      throw new ForbiddenException('Tenant ID is required');
    }
    const store = this.getTenantStore(tenantId);
    return Array.from(store.values()).sort(
      (a, b) => new Date(b.updatedAt).getTime() - new Date(a.updatedAt).getTime(),
    );
  }

  /**
   * Retrieves a specific template by ID.
   */
  async getTemplate(tenantId: string, id: string): Promise<HotspotPortalConfig> {
    const store = this.getTenantStore(tenantId);
    const template = store.get(id);
    if (!template) {
      throw new NotFoundException(`Portal template with ID "${id}" was not found`);
    }
    return template;
  }

  /**
   * Creates a new portal template for the tenant.
   */
  async createTemplate(
    tenantId: string,
    dto: CreatePortalTemplateDto,
  ): Promise<HotspotPortalConfig> {
    if (!tenantId) {
      throw new ForbiddenException('Tenant ID is required');
    }

    const store = this.getTenantStore(tenantId);
    const now = new Date().toISOString();
    const id = uuidv4();

    // If marked as default, unset other defaults
    if (dto.isDefault) {
      for (const t of store.values()) {
        t.isDefault = false;
      }
    }

    const template: HotspotPortalConfig = {
      id,
      tenantId,
      name: dto.name,
      themePreset: dto.themePreset ?? HotspotPortalThemePreset.MODERN_DARK,
      networkName: dto.networkName,
      title: dto.title ?? 'مرحباً بكم في شبكتنا',
      subtitle: dto.subtitle ?? 'أدخل كود الكرت للاتصال الفوري',
      logoUrl: dto.logoUrl ?? null,
      primaryColor: dto.primaryColor ?? '#0EA5E9',
      accentColor: dto.accentColor ?? '#10B981',
      backgroundColor: dto.backgroundColor ?? '#0F172A',
      cardColor: dto.cardColor ?? '#1E293B',
      textColor: dto.textColor ?? '#F8FAFC',
      loginMethod: dto.loginMethod ?? HotspotPortalLoginMethod.VOUCHER,
      showRemainingTime: dto.showRemainingTime ?? true,
      contactPhone: dto.contactPhone ?? null,
      termsText: dto.termsText ?? null,
      footerText: dto.footerText ?? 'مدعوم بواسطة منصة SudaFi',
      customCss: dto.customCss ?? null,
      isDefault: dto.isDefault ?? false,
      publishedDeviceId: null,
      lastPublishedAt: null,
      syncStatus: 'DRAFT',
      syncError: null,
      createdAt: now,
      updatedAt: now,
    };

    store.set(id, template);
    this.logger.log(`Created Hotspot Portal template "${template.name}" (${template.id}) for tenant ${tenantId}`);
    return template;
  }

  /**
   * Updates an existing portal template.
   */
  async updateTemplate(
    tenantId: string,
    id: string,
    dto: UpdatePortalTemplateDto,
  ): Promise<HotspotPortalConfig> {
    const template = await this.getTemplate(tenantId, id);
    const store = this.getTenantStore(tenantId);

    if (dto.isDefault) {
      for (const t of store.values()) {
        t.isDefault = false;
      }
    }

    const updated: HotspotPortalConfig = {
      ...template,
      ...dto,
      id: template.id,
      tenantId: template.tenantId,
      updatedAt: new Date().toISOString(),
    };

    store.set(id, updated);
    return updated;
  }

  /**
   * Deletes a portal template.
   */
  async deleteTemplate(tenantId: string, id: string): Promise<{ deleted: boolean; id: string }> {
    const store = this.getTenantStore(tenantId);
    if (!store.has(id)) {
      throw new NotFoundException(`Portal template with ID "${id}" was not found`);
    }
    if (store.size <= 1) {
      throw new BadRequestException('Cannot delete the last remaining portal template');
    }
    store.delete(id);
    return { deleted: true, id };
  }

  /**
   * Renders the safe live HTML preview for an existing template.
   */
  async renderPreview(tenantId: string, id: string): Promise<string> {
    const template = await this.getTemplate(tenantId, id);
    return this.compilerService.compileLoginHtml(template, 'preview');
  }

  /**
   * Renders the safe live HTML preview directly from draft unsaved input.
   */
  renderDraftPreview(dto: CreatePortalTemplateDto): string {
    const mockConfig: HotspotPortalConfig = {
      id: 'draft',
      tenantId: 'preview',
      name: dto.name || 'Draft Preview',
      themePreset: dto.themePreset ?? HotspotPortalThemePreset.MODERN_DARK,
      networkName: dto.networkName || 'شبكة الإنترنت',
      title: dto.title ?? 'مرحباً بكم في شبكتنا',
      subtitle: dto.subtitle ?? 'أدخل كود الكرت للاتصال الفوري',
      logoUrl: dto.logoUrl ?? null,
      primaryColor: dto.primaryColor ?? '#0EA5E9',
      accentColor: dto.accentColor ?? '#10B981',
      backgroundColor: dto.backgroundColor ?? '#0F172A',
      cardColor: dto.cardColor ?? '#1E293B',
      textColor: dto.textColor ?? '#F8FAFC',
      loginMethod: dto.loginMethod ?? HotspotPortalLoginMethod.VOUCHER,
      showRemainingTime: dto.showRemainingTime ?? true,
      contactPhone: dto.contactPhone ?? null,
      termsText: dto.termsText ?? null,
      footerText: dto.footerText ?? 'مدعوم بواسطة منصة SudaFi',
      customCss: dto.customCss ?? null,
      isDefault: false,
      publishedDeviceId: null,
      lastPublishedAt: null,
      syncStatus: 'DRAFT',
      syncError: null,
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
    };

    return this.compilerService.compileLoginHtml(mockConfig, 'preview');
  }

  /**
   * Inspects the target router's active HotSpot directory, profiles, and existing files.
   */
  async inspectHotspot(tenantId: string, deviceId: string): Promise<HotspotInspectionResult> {
    const device = await this.devicesService.findById(tenantId, deviceId);
    if (!device) {
      throw new NotFoundException(`جهاز الراوتر المحدد (${deviceId}) غير موجود`);
    }

    // Fast-path: If device is local-only Private LAN, avoid blocking network calls from cloud
    if (DevicesService?.isLocalOnlyPrivateLan?.(deviceId)) {
      return {
        deviceId,
        deviceName: device.name,
        activeDirectory: 'hotspot',
        hasFlashStorage: false,
        profiles: [{ name: 'hsprof1', htmlDirectory: 'hotspot' }],
        existingFilesCount: 0,
        existingFiles: [],
      };
    }

    // Default safe fallback if direct connection is not possible
    let activeDirectory = 'hotspot';
    let hasFlashStorage = false;
    const profiles: Array<{ name: string; htmlDirectory?: string }> = [];
    const existingFiles: string[] = [];

    if (this.mikrotikClientFactory && (device as any).passwordEncrypted) {
      try {
        const client: any = await this.mikrotikClientFactory.getClient(device as any);
        await client.connect();

        // 1. Get profiles
        try {
          const profRes = await client.executeCommand(['/ip/hotspot/profile/print']);
          const recs = profRes.filter((r: any) => r.type === '!re');
          for (const rec of recs) {
            const pName = rec.attributes['name'] ?? 'default';
            const hDir = rec.attributes['html-directory'] ?? 'hotspot';
            profiles.push({ name: pName, htmlDirectory: hDir });
            if (!activeDirectory || activeDirectory === 'hotspot') {
              activeDirectory = hDir;
            }
          }
        } catch {
          profiles.push({ name: 'hsprof1', htmlDirectory: 'hotspot' });
        }

        // 2. Get files and detect flash storage
        try {
          const fileRes = await client.executeCommand(['/file/print']);
          const fileRecs = fileRes.filter((r: any) => r.type === '!re');
          for (const f of fileRecs) {
            const fName = f.attributes['name'] ?? '';
            if (fName.startsWith('flash/') || fName === 'flash') {
              hasFlashStorage = true;
            }
            if (fName.startsWith(`${activeDirectory}/`) || fName.startsWith(`flash/${activeDirectory}/`)) {
              existingFiles.push(fName);
            }
          }
        } catch {
          // Keep empty if file list fails
        }
      } catch (err) {
        this.logger.warn(`Could not inspect router ${device.name} directly: ${err}`);
      }
    }

    return {
      deviceId,
      deviceName: device.name,
      activeDirectory,
      hasFlashStorage,
      profiles,
      existingFilesCount: existingFiles.length,
      existingFiles,
    };
  }

  /**
   * Publishes the compiled captive portal files or custom imported files to the MikroTik router.
   * Performs pre-checks, dynamic directory discovery, overwrite protection, and verification.
   */
  async publishToRouter(
    tenantId: string,
    deviceId: string,
    dto: PublishPortalDto,
  ): Promise<{
    operationId: string;
    queuedCommandId: string;
    status: string;
    directoryName: string;
    stagingDirectory?: string;
    filesCount: number;
    filesWritten?: string[];
    filesVerified?: string[];
    files?: HotspotPortalFile[];
    requiresLocalExecution?: boolean;
    profileUpdated?: string;
    profileSwitchVerified?: boolean;
    profileUpdatedHtmlDirectory?: string;
    profileResolution?: 'requested' | 'active-server' | 'canonical' | 'none';
    loginHtmlExpectedBytes?: number;
    loginHtmlVerifiedBytes?: number;
    originalProfileName?: string;
    originalHtmlDirectory?: string;
    originalHtmlDirectoryOverride?: string;
    rollbackSupported?: boolean;
    rollbackAttempted?: boolean;
    rollbackVerified?: boolean;
    message: string;
  }> {
    // 1. Strict Tenant Device Ownership Check
    const device = await this.devicesService.findById(tenantId, deviceId);
    if (!device) {
      throw new NotFoundException(`جهاز الراوتر المحدد (${deviceId}) غير موجود`);
    }

    // 2. Resolve Files Bundle
    let filesToWrite: HotspotPortalFile[] = [];
    const store = this.getTenantStore(tenantId);
    let template: HotspotPortalConfig | undefined;

    if (Array.isArray(dto.files) && dto.files.length > 0) {
      // Validate custom imported files
      const hasHtml = dto.files.some(
        (f) =>
          f.name.toLowerCase().endsWith('.html') ||
          f.name.toLowerCase().endsWith('.htm'),
      );
      if (!hasHtml) {
        throw new BadRequestException('يجب أن يحتوي مجلد الصفحة المستوردة على ملف HTML رئيسي (مثل login.html).');
      }

      for (const f of dto.files) {
        const clean = (f.name ?? '').replace(/^\/+/, '').trim();
        if (!clean || clean.includes('..') || !/^[a-zA-Z0-9_./-]+$/.test(clean)) {
          throw new BadRequestException(`اسم أو مسار الملف غير صالح: "${f.name}". يجب استخدام مسارات نسبية آمنة.`);
        }
        const ext = clean.substring(clean.lastIndexOf('.')).toLowerCase();
        const forbiddenExts = ['.exe', '.bat', '.cmd', '.sh', '.php', '.py', '.vbs', '.bin'];
        if (forbiddenExts.includes(ext)) {
          throw new BadRequestException(`امتداد الملف (${ext}) محظور لأسباب أمنية.`);
        }
        if (f.encoding === 'base64') {
          const raw = (f.content ?? '').trim();
          const binBuf = Buffer.from(raw, 'base64');
          if (!raw || binBuf.length === 0) {
            throw new BadRequestException(`محتوى الملف الثنائي "${clean}" فارغ أو تالف وغير صالح.`);
          }
        }
        filesToWrite.push({
          name: clean,
          content: f.content,
          encoding: f.encoding,
        });
      }
    } else {
      // Pre-built template compilation
      let targetPreset = HotspotPortalThemePreset.MODERN_DARK;
      if (dto.themePreset) {
        if (dto.themePreset === 'SUNSET_GOLD' || dto.themePreset === 'SUNSET_ORANGE') {
          targetPreset = HotspotPortalThemePreset.SUNSET_ORANGE;
        } else if (dto.themePreset === 'STARLINK_CYAN') {
          targetPreset = HotspotPortalThemePreset.STARLINK_CYAN;
        } else if (dto.themePreset === 'MINIMAL_LIGHT') {
          targetPreset = HotspotPortalThemePreset.MINIMAL_LIGHT;
        } else {
          targetPreset = HotspotPortalThemePreset.MODERN_DARK;
        }
      }

      const presetConfigs = this.getPresetConfigs();
      const basePreset = presetConfigs[targetPreset] || presetConfigs[HotspotPortalThemePreset.MODERN_DARK];

      if (dto.templateId) {
        template = await this.getTemplate(tenantId, dto.templateId);
      } else {
        const defaultTpl = Array.from(store.values()).find((t) => t.isDefault) || Array.from(store.values())[0];
        template = defaultTpl || {
          id: uuidv4(),
          tenantId,
          name: basePreset.name || 'قالب الهوتسبوت',
          themePreset: targetPreset,
          networkName: basePreset.networkName || 'شبكة الإنترنت',
          title: basePreset.title || 'مرحباً بكم في شبكتنا',
          subtitle: basePreset.subtitle || 'أدخل كود الكرت للاتصال الفوري',
          logoUrl: null,
          primaryColor: basePreset.primaryColor || '#0EA5E9',
          accentColor: basePreset.accentColor || '#10B981',
          backgroundColor: basePreset.backgroundColor || '#0F172A',
          cardColor: basePreset.cardColor || '#1E293B',
          textColor: basePreset.textColor || '#F8FAFC',
          loginMethod: basePreset.loginMethod || HotspotPortalLoginMethod.VOUCHER,
          showRemainingTime: true,
          contactPhone: null,
          termsText: null,
          footerText: basePreset.footerText || 'مدعوم بواسطة منصة SudaFi',
          customCss: null,
          isDefault: true,
          publishedDeviceId: null,
          lastPublishedAt: null,
          syncStatus: 'DRAFT',
          syncError: null,
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString(),
        };
      }

      // Apply theme preset styles if specified
      if (dto.themePreset) {
        template.themePreset = targetPreset;
        if (basePreset.primaryColor) template.primaryColor = basePreset.primaryColor;
        if (basePreset.accentColor) template.accentColor = basePreset.accentColor;
        if (basePreset.backgroundColor) template.backgroundColor = basePreset.backgroundColor;
        if (basePreset.cardColor) template.cardColor = basePreset.cardColor;
        if (basePreset.textColor) template.textColor = basePreset.textColor;
        if (basePreset.footerText) template.footerText = basePreset.footerText;
      }

      // Apply custom overrides from DTO
      if (dto.networkName && dto.networkName.trim().length > 0) {
        template.networkName = dto.networkName.trim();
      }
      if (dto.title && dto.title.trim().length > 0) {
        template.title = dto.title.trim();
      }
      if (dto.subtitle && dto.subtitle.trim().length > 0) {
        template.subtitle = dto.subtitle.trim();
      }
      if (dto.footerText && dto.footerText.trim().length > 0) {
        template.footerText = dto.footerText.trim();
      }

      if (dto.loginMethod) {
        if (dto.loginMethod === 'USER_PASS' || dto.loginMethod === 'USERNAME_PASSWORD') {
          template.loginMethod = HotspotPortalLoginMethod.USER_PASS;
        } else if (dto.loginMethod === 'BOTH') {
          template.loginMethod = HotspotPortalLoginMethod.BOTH;
        } else {
          template.loginMethod = HotspotPortalLoginMethod.VOUCHER;
        }
      }

      template.updatedAt = new Date().toISOString();
      store.set(template.id, template);

      const bundle = this.compilerService.compileAllFiles(template);
      filesToWrite = bundle.files;
    }

    // 2b. Central size budget gate (UTF-8 BYTES, never characters): reject any
    // text file above the protective RouterOS content ceiling BEFORE upload so
    // it can never be silently truncated. Binary (base64) files are exempt and
    // rely on post-upload byte-size verification instead. No auto-trimming.
    for (const f of filesToWrite) {
      if (f.encoding === 'base64') continue;
      const actualBytes = Buffer.byteLength(f.content ?? '', 'utf8');
      if (actualBytes > PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES) {
        throw new BadRequestException({
          code: 'PORTAL_FILE_SIZE_EXCEEDED',
          message: `حجم الملف "${f.name}" (${actualBytes} بايت UTF-8) يتجاوز الميزانية الآمنة (${PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES} بايت) المسموحة لرفع ملفات الصفحة إلى RouterOS. لم يتم الرفع لمنع الاقتطاع الصامت — يرجى تقليل المحتوى (مثل customCss) والمحاولة مجدداً.`,
          fileName: f.name,
          actualBytes,
          allowedBytes: PORTAL_TEXT_FILE_SIZE_BUDGET_BYTES,
        });
      }
    }

    const loginHtmlFile = filesToWrite.find((f) => f.name.toLowerCase().endsWith('login.html'));
    const loginHtmlExpectedBytes = loginHtmlFile
      ? Buffer.byteLength(loginHtmlFile.content ?? '', 'utf8')
      : undefined;

    const baseDir = dto.directoryName?.trim() || 'hotspot';
    if (!/^[a-zA-Z0-9_-]+$/.test(baseDir)) {
      throw new BadRequestException('اسم مجلد الراوتر يجب أن يكون حروف وأرقام إنجليزية بدون مسافات أو رموز خاصة');
    }

    const operationId = uuidv4();

    const isLocalPrivateLan = Boolean(DevicesService?.isLocalOnlyPrivateLan?.(deviceId));
    if (dto.compileOnly === true || isLocalPrivateLan) {
      if (template) {
        template.syncStatus = 'SYNCED';
        template.lastPublishedAt = new Date().toISOString();
        template.publishedDeviceId = deviceId;
        store.set(template.id, template);
      }
      return {
        operationId,
        queuedCommandId: 'local',
        status: 'LOCAL_DEPLOY_REQUIRED',
        directoryName: baseDir,
        filesCount: filesToWrite.length,
        files: filesToWrite,
        requiresLocalExecution: true,
        loginHtmlExpectedBytes,
        message:
          'تم تجهيز ملفات الصفحة بنجاح. الراوتر متصل محلياً؛ سيتم رفع الملفات مباشرة من الهاتف عبر الشبكة المحلية.',
      };
    }

    // 3. Direct Client Deployment (if direct connection available)
    if (this.mikrotikClientFactory && (device as any).passwordEncrypted) {
      try {
        const client: any = await this.mikrotikClientFactory.getClient(device as any);
        await client.connect();

        // 3a. Flash Storage & Directory Discovery
        let hasFlash = false;
        let allFileRecs: any[] = [];
        let initialFileListOk = false;
        try {
          const existingFilesRes = await client.executeCommand(['/file/print']);
          allFileRecs = existingFilesRes.filter((r: any) => r.type === '!re');
          hasFlash = allFileRecs.some((r: any) => (r.attributes['name'] ?? '').startsWith('flash/'));
          initialFileListOk = true;
        } catch {
          // Non-fatal, assume standard filesystem
        }

        const targetDir = hasFlash && !baseDir.startsWith('flash/') ? `flash/${baseDir}` : baseDir;
        // Staged Deployment: upload to a dedicated staging directory to preserve old portal intact
        const stagingDir = `${targetDir}-staging`;

        // 3b. Overwrite Protection in Staging
        const existingInStaging = allFileRecs.filter((r: any) =>
          (r.attributes['name'] ?? '').startsWith(`${stagingDir}/`),
        );

        if (existingInStaging.length > 0 && dto.overwriteConfirmed !== true) {
          throw new ConflictException({
            code: 'OVERWRITE_CONFIRMATION_REQUIRED',
            message: `المجلد المرحلي (${stagingDir}) يحتوي بالفعل على ${existingInStaging.length} ملفات سابقة. يلزم تأكيد الاستبدال للمتابعة بأمان.`,
            directory: stagingDir,
            existingFilesCount: existingInStaging.length,
          });
        }

        // 3c. Unified target-profile resolution (mirrored in Agent & Flutter paths):
        //     requested -> active-server -> canonical('Mikrotik' | 'default' | first) -> none.
        //     'none' is a hard failure: publishing without activating a profile would
        //     be a false success (files uploaded but never served).
        let originalProfileName: string | undefined;
        let originalHtmlDirectory: string | undefined;
        let originalHtmlDirectoryOverride = '';
        let targetProfileId: string | undefined;
        let profileResolution: 'requested' | 'active-server' | 'canonical' | 'none' = 'none';

        try {
          const profRes = await client.executeCommand(['/ip/hotspot/profile/print']);
          const profRecs = profRes.filter((r: any) => r.type === '!re');

          let activeServerProfileName: string | undefined;
          try {
            const hsRes = await client.executeCommand(['/ip/hotspot/print']);
            const hsRecs = hsRes.filter((r: any) => r.type === '!re');
            activeServerProfileName = hsRecs.find((h: any) => h.attributes['profile'])?.attributes['profile'];
          } catch {
            // Hotspot server print fallback
          }

          if (dto.applyToProfile) {
            const match = profRecs.find((r: any) => r.attributes['name'] === dto.applyToProfile!.trim());
            if (match) {
              originalProfileName = match.attributes['name'];
              originalHtmlDirectory = match.attributes['html-directory'] ?? 'hotspot';
              originalHtmlDirectoryOverride = (match.attributes['html-directory-override'] ?? '').trim();
              targetProfileId = match.attributes['.id'];
              profileResolution = 'requested';
            } else {
              this.logger.warn(
                `applyToProfile "${dto.applyToProfile}" not found on router ${device.name}; falling back to deterministic discovery.`,
              );
            }
          }

          if (!targetProfileId && activeServerProfileName) {
            const activeMatch = profRecs.find((r: any) => r.attributes['name'] === activeServerProfileName);
            if (activeMatch) {
              originalProfileName = activeMatch.attributes['name'];
              originalHtmlDirectory = activeMatch.attributes['html-directory'] ?? 'hotspot';
              originalHtmlDirectoryOverride = (activeMatch.attributes['html-directory-override'] ?? '').trim();
              targetProfileId = activeMatch.attributes['.id'];
              profileResolution = 'active-server';
            }
          }

          if (!targetProfileId && profRecs.length > 0) {
            const canonicalMatch =
              profRecs.find((r: any) => r.attributes['name'] === 'Mikrotik') ||
              profRecs.find((r: any) => r.attributes['name'] === 'default') ||
              profRecs[0];
            originalProfileName = canonicalMatch.attributes['name'];
            originalHtmlDirectory = canonicalMatch.attributes['html-directory'] ?? 'hotspot';
            originalHtmlDirectoryOverride = (canonicalMatch.attributes['html-directory-override'] ?? '').trim();
            targetProfileId = canonicalMatch.attributes['.id'];
            profileResolution = 'canonical';
          }
        } catch (profErr) {
          this.logger.warn(`Could not read original hotspot profiles: ${profErr}`);
        }

        if (!targetProfileId || !originalProfileName) {
          throw new BadGatewayException(
            `تعذر تحديد أي Hotspot Profile على الراوتر (${device.name}) — لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح. تأكد من وجود إعداد Hotspot على الراوتر ثم أعد المحاولة.`,
          );
        }

        // 3c-2. html-directory-override gate (P0): RouterOS serves the login
        // pages from html-directory-override when it is set AND its directory
        // exists — changing html-directory alone would then be a false success.
        // The override is a user setting: we never clear or change it silently,
        // so an active override is a hard rejection with an explicit message.
        // If the file listing is unavailable we cannot prove the override
        // directory is absent, so we fail closed rather than risk a false success.
        if (originalHtmlDirectoryOverride) {
          const overrideExists =
            !initialFileListOk ||
            allFileRecs.some((r: any) => {
              const n = r.attributes['name'] ?? '';
              return n === originalHtmlDirectoryOverride || n.startsWith(`${originalHtmlDirectoryOverride}/`);
            });
          if (overrideExists) {
            throw new ConflictException({
              code: 'HTML_DIRECTORY_OVERRIDE_ACTIVE',
              message: `لا يمكن النشر بأمان: البروفايل (${originalProfileName}) يستخدم html-directory-override=(${originalHtmlDirectoryOverride}) وهو مجلد موجود، لذا Hotspot يخدم صفحات الدخول منه ولا يكفي تغيير html-directory. لم يتم تغيير أي إعدادات وتجاوز الدليل (override) بقي كما هو. أزل أو افرغ html-directory-override يدوياً من الراوتر ثم أعد النشر.`,
              profileName: originalProfileName,
              htmlDirectoryOverride: originalHtmlDirectoryOverride,
            });
          }
        }

        // 3d. Upload Files to Staging Directory (Lossless Binary Support)
        const filesWritten: string[] = [];
        for (const file of filesToWrite) {
          const filePath = `${stagingDir}/${file.name}`;

          let contentsWord: string | Buffer;
          if (file.encoding === 'base64') {
            const binBuf = Buffer.from(file.content ?? '', 'base64');
            contentsWord = Buffer.concat([Buffer.from('=contents='), binBuf]);
          } else {
            contentsWord = `=contents=${file.content ?? ''}`;
          }

          const checkRes = await client.executeCommand(['/file/print', `?name=${filePath}`]);
          const existing = checkRes.find((r: any) => r.type === '!re');

          if (existing && existing.attributes['.id']) {
            const setRes = await client.executeCommand([
              '/file/set',
              `=.id=${existing.attributes['.id']}`,
              contentsWord,
            ]);
            const trap = setRes.find((r: any) => r.type === '!trap');
            if (trap) {
              throw new BadGatewayException(
                `تعذر تحديث ملف (${filePath}) على الراوتر: ${trap.attributes['message'] ?? 'فشل الأمر'}`,
              );
            }
          } else {
            const addRes = await client.executeCommand([
              '/file/add',
              `=name=${filePath}`,
              contentsWord,
            ]);
            const trap = addRes.find((r: any) => r.type === '!trap');
            if (trap) {
              throw new BadGatewayException(
                `تعذر إنشاء ملف (${filePath}) على الراوتر: ${trap.attributes['message'] ?? 'فشل الأمر'}`,
              );
            }
          }
          filesWritten.push(file.name);
        }

        // 3e. Comprehensive Post-upload Verification in Staging.
        // Fail-closed rules (P1): the file MUST exist at its full path inside
        // the target staging directory (never a basename fallback — a root file
        // with the same name must not satisfy the check), RouterOS MUST return
        // a `size` attribute (missing size = failed verification, not a pass),
        // and the reported size MUST equal the exact UTF-8 byte length sent.
        const filesVerified: string[] = [];
        let loginHtmlVerifiedBytes: number | undefined;
        let postFileNames: string[] = [];
        try {
          const postFileRes = await client.executeCommand(['/file/print']);
          const postRecs = postFileRes.filter((r: any) => r.type === '!re');
          const postFilesMap = new Map<string, { size: number; hasSizeAttr: boolean }>();
          for (const pr of postRecs) {
            const fName = pr.attributes['name'] ?? '';
            const hasSizeAttr = pr.attributes['size'] !== undefined;
            const fSize = parseInt(pr.attributes['size'] ?? '0', 10);
            postFilesMap.set(fName, { size: fSize, hasSizeAttr });
          }
          postFileNames = Array.from(postFilesMap.keys());

          for (const file of filesToWrite) {
            const fullStagingPath = `${stagingDir}/${file.name}`;
            const entry = postFilesMap.get(fullStagingPath);
            if (!entry) {
              throw new BadGatewayException({
                code: 'PORTAL_FILE_NOT_FOUND_IN_TARGET_DIR',
                message: `الملف (${file.name}) لم يتم العثور عليه داخل المجلد المستهدف (${fullStagingPath}) بعد الرفع — رُفض التحقق (لا يُقبل الوجود في مسار آخر). لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.`,
              });
            }
            if (!entry.hasSizeAttr) {
              throw new BadGatewayException({
                code: 'PORTAL_FILE_SIZE_MISSING',
                message: `لم يرجع RouterOS حقل size للملف (${fullStagingPath}) — رُفض التحقق (fail-closed: الوجود وحده ليس دليلاً على سلامة المحتوى). لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.`,
              });
            }
            const expectedBytes =
              file.encoding === 'base64'
                ? Buffer.from(file.content ?? '', 'base64').length
                : Buffer.byteLength(file.content ?? '', 'utf8');
            if (entry.size !== expectedBytes) {
              if (entry.size < expectedBytes) {
                throw new BadGatewayException(
                  `الملف (${file.name}) رُفع بحجم ناقص على الراوتر (${entry.size} من أصل ${expectedBytes} بايت). تم إلغاء تفعيل البروفايل لضمان سلامة صفحة الدخول.`,
                );
              }
              throw new BadGatewayException(
                `الملف (${file.name}) رُفع بحجم غير مطابق على الراوتر (${entry.size} بدل ${expectedBytes} بايت). تم إلغاء تفعيل البروفايل لضمان سلامة صفحة الدخول.`,
              );
            }
            if (file.name.toLowerCase().endsWith('login.html')) {
              loginHtmlVerifiedBytes = entry.size;
            }
            filesVerified.push(file.name);
          }

          // No false success: every uploaded file must have been found and
          // verified on the router before the profile is allowed to switch.
          if (filesVerified.length < filesToWrite.length) {
            throw new BadGatewayException(
              `التحقق المرحلي غير مكتمل: تم التحقق من ${filesVerified.length} من أصل ${filesToWrite.length} ملفات. لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.`,
            );
          }
        } catch (verifErr) {
          if (verifErr instanceof BadGatewayException) throw verifErr;
          // Fail-closed: an unexpected verification error (e.g. the file listing
          // itself failed) must never be treated as a successful verification.
          throw new BadGatewayException({
            code: 'PORTAL_VERIFY_FAILED',
            message: `فشل التحقق من الملفات المرفوعة على الراوتر: ${verifErr instanceof Error ? verifErr.message : String(verifErr)}. لم يتم تغيير html-directory ولن يُعلَّم النشر كناجح.`,
          });
        }

        if (filesVerified.length < filesWritten.length) {
          throw new BadGatewayException(
            `فشل التحقق من اكتمال رفع الملفات في المجلد المرحلي (${filesVerified.length}/${filesWritten.length}). تم إلغاء تفعيل البروفايل لضمان بقاء الصفحة السابقة سليمة.`,
          );
        }

        // 3f. Atomic HotSpot Profile Activation with READ-BACK VERIFICATION
        // (only after 100% file verification; success is never claimed without
        // re-reading BOTH html-directory and html-directory-override from the
        // router and confirming the directory Hotspot will actually serve from)
        let profileUpdated: string | undefined;
        let profileSwitchVerified = false;
        let profileUpdatedHtmlDirectory: string | undefined;
        if (targetProfileId && originalProfileName) {
          try {
            const setRes = await client.executeCommand([
              '/ip/hotspot/profile/set',
              `=.id=${targetProfileId}`,
              `=html-directory=${stagingDir}`,
            ]);
            const trap = setRes.find((r: any) => r.type === '!trap');
            if (trap) {
              throw new Error(trap.attributes['message'] ?? 'Trap error on profile set');
            }

            // Read-after-write: re-read the profile and confirm both values.
            const verifyRes = await client.executeCommand(['/ip/hotspot/profile/print']);
            const verifyRec = verifyRes
              .filter((r: any) => r.type === '!re')
              .find((r: any) => r.attributes['.id'] === targetProfileId);
            const readBack = verifyRec?.attributes['html-directory'];
            const readBackOverride = (verifyRec?.attributes['html-directory-override'] ?? '').trim();
            // The directory Hotspot will ACTUALLY serve from: an existing
            // html-directory-override always wins over html-directory.
            const overrideActiveNow =
              readBackOverride.length > 0 &&
              postFileNames.some((n) => n === readBackOverride || n.startsWith(`${readBackOverride}/`));
            const servedDirectory = overrideActiveNow ? readBackOverride : readBack;
            if (readBack !== stagingDir || servedDirectory !== stagingDir) {
              throw new Error(
                `read-back mismatch: html-directory="${readBack ?? 'غير متاح'}", html-directory-override="${readBackOverride || 'فارغ'}", المجلد الفعلي الذي سيقدمه Hotspot="${servedDirectory ?? 'غير متاح'}" بدلاً من "${stagingDir}"`,
              );
            }

            profileUpdated = originalProfileName;
            profileSwitchVerified = true;
            profileUpdatedHtmlDirectory = readBack;
          } catch (switchErr) {
            // Verified rollback (P0): restore the ORIGINAL value, then READ IT
            // BACK and compare. A rollback is never "successful" merely because
            // the set command was sent, and a restore failure is never hidden
            // behind an empty catch or a "preserved" claim without proof.
            let rollbackAttempted = false;
            let rollbackVerified = false;
            let rollbackReadBack: string | undefined;
            let rollbackError: string | undefined;
            if (originalHtmlDirectory) {
              rollbackAttempted = true;
              try {
                const restoreRes = await client.executeCommand([
                  '/ip/hotspot/profile/set',
                  `=.id=${targetProfileId}`,
                  `=html-directory=${originalHtmlDirectory}`,
                ]);
                const restoreTrap = restoreRes.find((r: any) => r.type === '!trap');
                if (restoreTrap) {
                  throw new Error(restoreTrap.attributes['message'] ?? 'Trap error on rollback set');
                }
                const rbRes = await client.executeCommand(['/ip/hotspot/profile/print']);
                const rbRec = rbRes
                  .filter((r: any) => r.type === '!re')
                  .find((r: any) => r.attributes['.id'] === targetProfileId);
                rollbackReadBack = rbRec?.attributes['html-directory'];
                rollbackVerified = rollbackReadBack === originalHtmlDirectory;
                if (!rollbackVerified) {
                  rollbackError = `القراءة بعد الاستعادة "${rollbackReadBack ?? 'غير متاح'}" لا تطابق القيمة الأصلية "${originalHtmlDirectory}"`;
                }
              } catch (restoreErr) {
                rollbackVerified = false;
                rollbackError = restoreErr instanceof Error ? restoreErr.message : String(restoreErr);
              }
            }
            const rollbackMessage = !rollbackAttempted
              ? 'لم تُحاوَل الاستعادة لعدم توفر قيمة أصلية محفوظة.'
              : rollbackVerified
                ? `تمت استعادة الإعداد الأصلي (${originalHtmlDirectory}) والتحقق منها بالقراءة بعد الاستعادة.`
                : `تنبيه: تعذر إثبات استعادة الإعداد الأصلي (${originalHtmlDirectory}) — ${rollbackError ?? 'لم تتطابق القراءة بعد الاستعادة'} — قد يبقى الراوتر على إعداد غير متوقع (rollbackVerified=false).`;
            throw new BadGatewayException({
              code: 'PROFILE_SWITCH_FAILED',
              message: `فشل تفعيل البروفايل (${originalProfileName}) إلى المجلد الجديد: ${switchErr}. ${rollbackMessage}`,
              rollbackAttempted,
              rollbackVerified,
              originalHtmlDirectory,
              rollbackReadBackHtmlDirectory: rollbackReadBack,
            });
          }
        }

        if (template) {
          template.syncStatus = 'SYNCED';
          template.lastPublishedAt = new Date().toISOString();
          template.publishedDeviceId = deviceId;
          store.set(template.id, template);
        }

        const resolutionNote =
          profileResolution === 'requested'
            ? ''
            : profileResolution === 'active-server'
              ? ` (البروفايل المطلوب غير موجود؛ تم استخدام البروفايل النشط تلقائياً)`
              : ` (تم استخدام بروفايل مرجعي: ${originalProfileName})`;

        return {
          operationId,
          queuedCommandId: 'direct',
          status: 'COMPLETED',
          directoryName: targetDir,
          stagingDirectory: stagingDir,
          filesCount: filesToWrite.length,
          filesWritten,
          filesVerified,
          profileUpdated,
          profileSwitchVerified,
          profileUpdatedHtmlDirectory,
          profileResolution,
          loginHtmlExpectedBytes,
          loginHtmlVerifiedBytes,
          originalProfileName,
          originalHtmlDirectory,
          originalHtmlDirectoryOverride,
          rollbackSupported: Boolean(originalProfileName && originalHtmlDirectory),
          // No rollback was needed on the success path (nothing to restore).
          rollbackAttempted: false,
          // Only meaningful when rollbackAttempted is true; never claimed
          // without a post-restore read-back.
          rollbackVerified: false,
          message: `تم رفع ${filesWritten.length} ملف مرحلياً والتحقق منها بنسبة 100% في (${stagingDir})، وتم التحقق بقراءة القيمتين (html-directory و html-directory-override) بعد التغيير للتأكد أن المجلد الذي سيقدمه Hotspot هو (${stagingDir}) للبروفايل (${profileUpdated ?? 'غير محدد'})${resolutionNote}. تم حفظ الإعدادات السابقة (${originalHtmlDirectory ?? 'hotspot'}) للتراجع الفوري عند الحاجة.`,
        };
      } catch (directErr) {
        if (
          directErr instanceof ConflictException ||
          directErr instanceof BadRequestException ||
          directErr instanceof BadGatewayException
        ) {
          throw directErr;
        }
        this.logger.warn(`Direct client upload failed on router ${device.name}, falling back to agent queue: ${directErr}`);
      }
    }

    // 4. Fallback to Agent Queue if direct connection is offline or unavailable
    try {
      const queued = await this.agentService.queueCommand(tenantId, deviceId, {
        operationId,
        type: AgentCommandType.HOTSPOT_PORTAL_PUBLISH,
        payload: {
          templateId: template?.id,
          directoryName: baseDir,
          files: filesToWrite,
          applyToProfile: dto.applyToProfile,
          overwriteConfirmed: dto.overwriteConfirmed,
        },
      });

      if (template) {
        template.syncStatus = 'PENDING';
        template.lastPublishedAt = new Date().toISOString();
        template.publishedDeviceId = deviceId;
        store.set(template.id, template);
      }

      return {
        operationId,
        queuedCommandId: queued.id,
        status: 'PENDING',
        directoryName: baseDir,
        filesCount: filesToWrite.length,
        loginHtmlExpectedBytes,
        message: `تم جدولة نشر صفحة الدخول إلى الراوتر (${device.name}) بنجاح. حالة الأمر: قيد الانتظار (PENDING)`,
      };
    } catch (queueErr: any) {
      const isPrivateLanHost = this.isPrivateHost((device as any).host ?? '');
      const queueErrMsg = queueErr instanceof Error ? queueErr.message : String(queueErr);
      if (isPrivateLanHost) {
        if (template) {
          template.syncStatus = 'SYNCED';
          template.lastPublishedAt = new Date().toISOString();
          template.publishedDeviceId = deviceId;
          store.set(template.id, template);
        }
        return {
          operationId,
          queuedCommandId: 'local',
          status: 'LOCAL_DEPLOY_REQUIRED',
          directoryName: baseDir,
          filesCount: filesToWrite.length,
          files: filesToWrite,
          requiresLocalExecution: true,
          message:
            'تم تجهيز ملفات الصفحة بنجاح. الراوتر يعمل بعنوان LAN خاص ولا يوجد Agent مرتبط؛ يلزم الرفع المباشر من الهاتف عبر الشبكة المحلية.',
        };
      }
      if (queueErrMsg.includes('No active agent is paired')) {
        throw new BadRequestException({
          code: 'NO_ACTIVE_AGENT_PAIRED',
          message:
            'تعذر الوصول المباشر للراوتر من السحابة ولا يوجد Agent مرتبط به حالياً. يرجى الاتصال بنفس شبكة الواي فاي المحلية أو تفعيل الربط بالراوتر.',
        });
      }
      throw queueErr;
    }
  }

  /**
   * Reverts the hotspot profile's html-directory to its previously saved setting.
   */
  async rollbackProfile(
    tenantId: string,
    deviceId: string,
    dto: { profileName: string; htmlDirectory: string },
  ): Promise<{ success: boolean; message: string; profile: string; htmlDirectory: string }> {
    const device = await this.devicesService.findById(tenantId, deviceId);
    if (!device) {
      throw new NotFoundException(`جهاز الراوتر المحدد (${deviceId}) غير موجود`);
    }

    if (!dto.profileName || !dto.htmlDirectory) {
      throw new BadRequestException('يجب تحديد اسم البروفايل ومجلد الـ HTML السابق لإتمام التراجع.');
    }

    if (this.mikrotikClientFactory && (device as any).passwordEncrypted) {
      const client: any = await this.mikrotikClientFactory.getClient(device as any);
      await client.connect();

      const profRes = await client.executeCommand(['/ip/hotspot/profile/print', `?name=${dto.profileName}`]);
      const targetProf = profRes.find((r: any) => r.type === '!re');
      if (!targetProf || !targetProf.attributes['.id']) {
        throw new NotFoundException(`لم يتم العثور على بروفايل باسم "${dto.profileName}" على الراوتر`);
      }

      const setRes = await client.executeCommand([
        '/ip/hotspot/profile/set',
        `=.id=${targetProf.attributes['.id']}`,
        `=html-directory=${dto.htmlDirectory}`,
      ]);
      const trap = setRes.find((r: any) => r.type === '!trap');
      if (trap) {
        throw new BadGatewayException(`فشل التراجع عن إعدادات البروفايل: ${trap.attributes['message'] ?? 'فشل الأمر'}`);
      }

      return {
        success: true,
        message: `تم التراجع بنجاح: تم إعادة بروفايل (${dto.profileName}) إلى مجلد (${dto.htmlDirectory}) السابق.`,
        profile: dto.profileName,
        htmlDirectory: dto.htmlDirectory,
      };
    }

    throw new BadRequestException('لا يتوفر اتصال مباشر بالراوتر لتنفيذ أمر التراجع الفوري.');
  }
}

