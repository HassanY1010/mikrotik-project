import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Res,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import type { Response } from 'express';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { DevicesService, DeviceResponse } from './devices.service';
import { CreateDeviceDto } from './dto/create-device.dto';
import { UpdateDeviceDto } from './dto/update-device.dto';
import { CreateBackupDto, RecordLocalBackupDto } from './dto/create-backup.dto';
import { RestoreBackupDto } from './dto/restore-backup.dto';
import { TestDeviceConnectionDto } from './dto/test-device-connection.dto';
import { ReportLocalTelemetryDto } from './dto/report-local-telemetry.dto';
import { ProvisionPreviewDto } from './dto/provision-preview.dto';
import { ProvisionApplyDto } from './dto/provision-apply.dto';
import { RouterProvisioningService } from './services/router-provisioning.service';
import { JwtAuthGuard } from '../../core/guards/jwt-auth.guard';
import { TenantGuard } from '../../core/multi-tenancy/tenant.guard';
import { RolesGuard } from '../../core/guards/roles.guard';
import { Roles } from '../../core/decorators/roles.decorator';
import { TenantId } from '../../core/decorators/tenant-id.decorator';
import { CurrentUser, RequestUser } from '../../core/decorators/current-user.decorator';
import { RoleName } from '@mikrotik-saas/shared-types';
import { RouterResource, ConnectedDeviceItem } from '../../core/mikrotik/interfaces/mikrotik-client.interface';

@ApiTags('devices')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, TenantGuard, RolesGuard)
@Controller('devices')
export class DevicesController {
  constructor(
    private readonly devicesService: DevicesService,
    private readonly provisioningService: RouterProvisioningService,
  ) {}

  @Get()
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List all MikroTik routers belonging to the current tenant' })
  @ApiResponse({ status: 200, description: 'List of devices' })
  async findAll(
    @CurrentUser('tenantId') tenantId?: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<DeviceResponse[]> {
    return this.devicesService.findAll(tenantId, currentUser);
  }

  @Post('test-connection')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Test direct live connectivity to a MikroTik router before saving' })
  @ApiResponse({ status: 200, description: 'Test result with detailed stages and latency' })
  async testDirectConnection(
    @TenantId() tenantId: string,
    @Body() dto: TestDeviceConnectionDto,
  ) {
    return this.devicesService.testDirectConnection(tenantId, dto);
  }

  @Get(':id')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Get details of a specific MikroTik router' })
  @ApiResponse({ status: 200, description: 'Device details' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  async findById(
    @Param('id') id: string,
    @CurrentUser('tenantId') tenantId?: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<DeviceResponse> {
    return this.devicesService.findById(tenantId, id, currentUser);
  }

  @Post()
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Add a new MikroTik router (enforces subscription maxRouters limit)' })
  @ApiResponse({ status: 201, description: 'Device created and credentials encrypted' })
  @ApiResponse({ status: 403, description: 'Subscription limit reached' })
  @ApiResponse({ status: 409, description: 'Host and port already registered' })
  async create(
    @TenantId() tenantId: string,
    @Body() dto: CreateDeviceDto,
  ): Promise<DeviceResponse> {
    return this.devicesService.create(tenantId, dto);
  }

  @Patch(':id')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Update MikroTik router settings or credentials' })
  @ApiResponse({ status: 200, description: 'Device updated' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  async update(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateDeviceDto,
  ): Promise<DeviceResponse> {
    return this.devicesService.update(tenantId, id, dto);
  }

  @Delete(':id')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Soft delete a MikroTik router' })
  @ApiResponse({ status: 200, description: 'Device deleted' })
  @ApiResponse({ status: 404, description: 'Device not found' })
  async remove(
    @TenantId() tenantId: string,
    @Param('id') id: string,
  ): Promise<{ success: boolean; message: string }> {
    return this.devicesService.remove(tenantId, id);
  }

  @Post(':id/test-connection')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Test live connectivity to MikroTik router and sync status' })
  @ApiResponse({ status: 200, description: 'Test result with latency and router resource metrics' })
  async testConnection(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<{
    success: boolean;
    stage?: string;
    code?: string;
    message?: string;
    latencyMs?: number;
    resource?: RouterResource;
    routerInfo?: Record<string, unknown>;
    error?: string;
    isPrivateLan?: boolean;
    localPreserved?: boolean;
  }> {
    return this.devicesService.testConnection(tenantId, id, currentUser);
  }

  @Post(':id/local-telemetry')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Record validated router status and resource telemetry verified locally over client LAN',
  })
  @ApiResponse({ status: 200, description: 'Updated router device state' })
  @ApiResponse({ status: 403, description: 'Device access denied' })
  @ApiResponse({ status: 409, description: 'Stale telemetry timestamp rejected' })
  async reportLocalTelemetry(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() dto: ReportLocalTelemetryDto,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<DeviceResponse> {
    return this.devicesService.reportLocalTelemetry(tenantId, id, dto, currentUser);
  }

  @Get(':id/resources')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({
    summary: 'Fetch live system resources (CPU, RAM, Uptime) directly from RouterOS',
  })
  @ApiResponse({ status: 200, description: 'Live system resource metrics' })
  async getSystemResource(
    @TenantId() tenantId: string,
    @Param('id') id: string,
  ): Promise<RouterResource> {
    return this.devicesService.getSystemResource(tenantId, id);
  }

  @Get(':id/diagnostics')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Get unified diagnostics metrics for a router' })
  @ApiResponse({ status: 200, description: 'Diagnostics metrics' })
  async getDiagnostics(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.devicesService.getDiagnostics(tenantId, id);
  }

  @Post(':id/ping')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Quick ping / test connection to MikroTik router' })
  @ApiResponse({ status: 200, description: 'Ping response' })
  async pingDevice(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.devicesService.testConnection(tenantId, id);
  }

  @Post(':id/reboot')
  @Roles(RoleName.SUPER_ADMIN, RoleName.OWNER, RoleName.TENANT_ADMIN, RoleName.ADMIN)
  @ApiOperation({ summary: 'Remotely reboot MikroTik router' })
  @ApiResponse({ status: 200, description: 'Reboot signal sent' })
  async rebootDevice(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.devicesService.reboot(tenantId, id);
  }

  @Post(':id/emergency-lock')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Toggle emergency lock to halt or resume router operations' })
  @ApiResponse({ status: 200, description: 'Emergency lock status updated' })
  async toggleEmergencyLock(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: any,
    @CurrentUser('id') userId: string,
  ) {
    const locked = body?.locked !== undefined ? Boolean(body.locked) : Boolean(body?.lock);
    return this.devicesService.toggleEmergencyLock(tenantId, id, locked, userId);
  }

  @Post(':id/anti-tethering')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Toggle anti-tethering (TTL rule) to prevent hotspot sharing' })
  @ApiResponse({ status: 200, description: 'Anti-tethering status updated' })
  async toggleAntiTethering(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: any,
    @CurrentUser('id') userId: string,
  ) {
    const enabled = body?.enabled !== undefined ? Boolean(body.enabled) : Boolean(body?.enable);
    return this.devicesService.toggleAntiTethering(tenantId, id, enabled, userId);
  }

  @Post(':id/backup')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Create a live system backup on the MikroTik router' })
  @ApiResponse({ status: 201, description: 'Backup created successfully on router' })
  async createBackup(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() dto: CreateBackupDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.devicesService.createBackup(tenantId, id, dto?.name, dto?.password, userId);
  }

  @Get(':id/backups')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'List backup files stored on the MikroTik router' })
  @ApiResponse({ status: 200, description: 'List of backup files' })
  async listBackups(@TenantId() tenantId: string, @Param('id') id: string) {
    return this.devicesService.listBackups(tenantId, id);
  }

  @Post(':id/backups/record-local')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record a backup created directly by mobile client over local LAN' })
  @ApiResponse({ status: 200, description: 'Local backup recorded' })
  async recordLocalBackup(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() body: RecordLocalBackupDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.devicesService.recordLocalBackup(tenantId, id, body, userId);
  }

  @Get(':id/backups/:filename/download')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Securely download a backup file from the MikroTik router' })
  @ApiResponse({ status: 200, description: 'Binary backup file stream' })
  async downloadBackup(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Param('filename') filename: string,
    @CurrentUser('id') userId: string,
    @Res() res: Response,
  ) {
    const { buffer, filename: safeFilename, size } = await this.devicesService.downloadBackup(
      tenantId,
      id,
      filename,
      userId,
    );

    res.set({
      'Content-Type': 'application/octet-stream',
      'Content-Disposition': `attachment; filename="${safeFilename}"`,
      'Content-Length': size.toString(),
      'Cache-Control': 'no-store, no-cache, must-revalidate, private',
    });

    res.end(buffer);
  }

  @Post(':id/backups/restore')
  @Roles(RoleName.SUPER_ADMIN, RoleName.OWNER, RoleName.TENANT_ADMIN, RoleName.ADMIN)
  @ApiOperation({ summary: 'Restore a backup file on the MikroTik router and reboot it' })
  @ApiResponse({ status: 200, description: 'Backup restore initiated, router rebooting' })
  async restoreBackup(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() dto: RestoreBackupDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.devicesService.restoreBackup(
      tenantId,
      id,
      dto.filename,
      dto.password,
      dto.confirmed,
      userId,
    );
  }

  @Get(':id/connected-devices')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({
    summary: 'List all connected devices (DHCP leases, ARP entries, Neighbors) for a specific router',
  })
  @ApiResponse({
    status: 200,
    description: 'List of connected devices with active status and classification',
  })
  async getConnectedDevices(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<ConnectedDeviceItem[]> {
    return this.devicesService.getConnectedDevices(tenantId, id, currentUser);
  }

  @Get(':id/router-users')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({
    summary: 'List all Hotspot users currently stored in MikroTik router memory',
  })
  @ApiResponse({
    status: 200,
    description: 'List of Hotspot users in router memory (/ip/hotspot/user/print)',
  })
  async getRouterUsers(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<any[]> {
    return this.devicesService.getRouterHotspotUsers(tenantId, id, currentUser);
  }

  @Get(':id/simple-queues')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({
    summary: 'List all Simple Queues live from the selected MikroTik router',
  })
  @ApiResponse({
    status: 200,
    description: 'List of Simple Queues from RouterOS (/queue/simple)',
  })
  async getSimpleQueues(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<any[]> {
    return this.devicesService.listSimpleQueues(tenantId, id, currentUser);
  }

  @Get(':id/interfaces')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List all Interfaces live from the selected MikroTik router' })
  @ApiResponse({ status: 200, description: 'List of Interfaces from RouterOS' })
  async getInterfaces(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<any[]> {
    return this.devicesService.listInterfaces(tenantId, id, currentUser);
  }

  @Get(':id/dhcp')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List DHCP Servers and Leases live from the selected MikroTik router' })
  @ApiResponse({ status: 200, description: 'DHCP Servers and Leases from RouterOS' })
  async getDhcp(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ) {
    return this.devicesService.listDhcp(tenantId, id, currentUser);
  }

  @Get(':id/firewall')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List Firewall NAT, Mangle, and Filter rules live from the selected MikroTik router' })
  @ApiResponse({ status: 200, description: 'Firewall rules from RouterOS' })
  async getFirewall(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ) {
    return this.devicesService.listFirewall(tenantId, id, currentUser);
  }

  @Post(':id/reconcile')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
  )
  @ApiOperation({
    summary: 'Reverse synchronization: Reconcile external changes from MikroTik (WinBox, WebFig, Terminal) into SudaFi database',
  })
  @ApiResponse({
    status: 200,
    description: 'Detailed reconciliation summary of added, updated, and missing items',
  })
  async reconcile(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ): Promise<any> {
    return this.devicesService.reconcile(tenantId, id, currentUser);
  }

  @Get(':id/local-credentials')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({
    summary: 'Get decrypted credentials for local LAN device direct operations',
  })
  @ApiResponse({
    status: 200,
    description: 'Decrypted credentials for local LAN connection',
  })
  async getLocalCredentials(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @CurrentUser() currentUser?: RequestUser,
  ) {
    return this.devicesService.getLocalCredentials(tenantId, id, currentUser);
  }

  // ===========================================================================
  // Router Provisioning & Setup Wizard Endpoints
  // ===========================================================================

  @Get(':id/provision/discover')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Discover live network interfaces, bridges, IPs and hotspot services on router' })
  @ApiResponse({ status: 200, description: 'Live router network discovery snapshot' })
  async discoverNetwork(
    @TenantId() tenantId: string,
    @Param('id') id: string,
  ) {
    return this.provisioningService.discover(tenantId, id);
  }

  @Post(':id/provision/discover')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Save or sync client-discovered live network snapshot' })
  @ApiResponse({ status: 200, description: 'Snapshot synchronized successfully' })
  async syncDiscoveredNetwork(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() snapshot: any,
  ) {
    return this.provisioningService.saveDiscoverySnapshot(tenantId, id, snapshot);
  }

  @Post(':id/provision/preview')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Generate a non-destructive preview with conflict checks and RouterOS commands' })
  @ApiResponse({ status: 200, description: 'Provisioning preview plan with commands and warnings' })
  async previewProvisioning(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() dto: ProvisionPreviewDto,
  ) {
    return this.provisioningService.preview(tenantId, id, dto);
  }

  @Post(':id/provision/apply')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Safely execute router provisioning with backup and multi-point verification' })
  @ApiResponse({ status: 200, description: 'Provisioning execution results with step logs and diagnostics' })
  async applyProvisioning(
    @TenantId() tenantId: string,
    @Param('id') id: string,
    @Body() dto: ProvisionApplyDto,
    @CurrentUser('id') userId: string,
  ) {
    return this.provisioningService.apply(tenantId, id, dto, userId);
  }
}
