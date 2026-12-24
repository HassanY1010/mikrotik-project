import {
  Controller,
  Get,
  Post,
  Patch,
  Delete,
  Param,
  Body,
  Query,
  UseGuards,
  HttpCode,
  HttpStatus,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth } from '@nestjs/swagger';
import { HotspotService } from './hotspot.service';
import { CreateProfileDto } from './dto/create-profile.dto';
import { UpdateProfileDto } from './dto/update-profile.dto';
import { HotspotActiveSessionsResponseDto } from './dto/enriched-hotspot-session.dto';
import { JwtAuthGuard } from '../../core/guards/jwt-auth.guard';
import { TenantGuard } from '../../core/multi-tenancy/tenant.guard';
import { RolesGuard } from '../../core/guards/roles.guard';
import { Roles } from '../../core/decorators/roles.decorator';
import { TenantId } from '../../core/decorators/tenant-id.decorator';
import { CurrentUser, RequestUser } from '../../core/decorators/current-user.decorator';
import { RoleName } from '@mikrotik-saas/shared-types';

@ApiTags('hotspot')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, TenantGuard, RolesGuard)
@Controller('devices/:deviceId/hotspot')
export class HotspotController {
  constructor(private readonly hotspotService: HotspotService) {}

  @Get('pools')
  @Roles(RoleName.TENANT_ADMIN, RoleName.MANAGER, RoleName.CASHIER)
  @ApiOperation({ summary: 'List IP pools from the connected MikroTik router' })
  @ApiResponse({ status: 200, description: 'List of IP pools' })
  async listIpPools(
    @TenantId() tenantId: string,
    @Param('deviceId') deviceId: string,
    @CurrentUser() currentUser: RequestUser,
  ) {
    return this.hotspotService.listIpPools(tenantId, deviceId, currentUser);
  }

  @Get('profiles')
  @Roles(RoleName.TENANT_ADMIN, RoleName.MANAGER, RoleName.CASHIER)
  @ApiOperation({ summary: 'List all Hotspot user profiles for this router' })
  @ApiResponse({ status: 200, description: 'List of profiles' })
  async listProfiles(
    @TenantId() tenantId: string,
    @Param('deviceId') deviceId: string,
    @CurrentUser() currentUser: RequestUser,
  ) {
    return this.hotspotService.listProfiles(tenantId, deviceId, currentUser);
  }

  @Post('profiles')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new Hotspot user profile on the router and platform' })
  @ApiResponse({ status: 201, description: 'Profile created' })
  @ApiResponse({ status: 409, description: 'Profile already exists' })
  async createProfile(
    @TenantId() tenantId: string,
    @Param('deviceId') deviceId: string,
    @Body() dto: CreateProfileDto,
    @CurrentUser() currentUser: RequestUser,
  ) {
    return this.hotspotService.createProfile(tenantId, deviceId, dto, currentUser);
  }

  @Post('profiles/sync')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({
    summary: 'Sync profiles directly from the physical MikroTik router into database',
  })
  @ApiResponse({ status: 200, description: 'Profiles synced' })
  async syncProfiles(
    @TenantId() tenantId: string,
    @Param('deviceId') deviceId: string,
    @CurrentUser() currentUser: RequestUser,
    @Body('profiles') clientProfiles?: any[],
  ) {
    return this.hotspotService.syncProfiles(tenantId, deviceId, currentUser, clientProfiles);
  }

  @Delete('profiles/:profileId')
  @Roles(RoleName.TENANT_ADMIN)
  @ApiOperation({ summary: 'Delete a Hotspot user profile from router and platform' })
  @ApiResponse({ status: 200, description: 'Profile deleted' })
  async deleteProfile(
    @TenantId() tenantId: string,
    @Param('deviceId') deviceId: string,
    @Param('profileId') profileId: string,
    @CurrentUser() currentUser: RequestUser,
    @Query('syncToRouter') syncToRouterQuery?: string,
  ) {
    const syncToRouter = syncToRouterQuery !== 'false';
    return this.hotspotService.deleteProfile(tenantId, deviceId, profileId, currentUser, syncToRouter);
  }

  @Get('sessions')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List live active Hotspot sessions connected to the router' })
  @ApiResponse({ status: 200, type: HotspotActiveSessionsResponseDto, description: 'Enriched list of active sessions with accounting and rate-limit details' })
  async listActiveSessions(
    @CurrentUser('tenantId') tenantId: string,
    @Param('deviceId') deviceId: string,
    @Query('search') search?: string,
    @CurrentUser() currentUser?: RequestUser,
  ) {
    return this.hotspotService.listAllActiveSessions(tenantId, deviceId, search, currentUser);
  }

  @Post('sessions/:sessionId/kick')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Disconnect / kick an active Hotspot session from the router' })
  @ApiResponse({ status: 200, description: 'Session kicked' })
  async kickSession(
    @CurrentUser('tenantId') tenantId: string | undefined,
    @CurrentUser('id') userId: string | undefined,
    @Param('deviceId') deviceId: string,
    @Param('sessionId') sessionId: string,
    @Body('username') username?: string,
    @Body('ipAddress') ipAddress?: string,
    @CurrentUser() currentUser?: RequestUser,
  ) {
    return this.hotspotService.kickSession(tenantId ?? '', deviceId, sessionId, username, ipAddress, userId, currentUser);
  }
}

@ApiTags('hotspot')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, TenantGuard, RolesGuard)
@Controller('hotspot')
export class TenantHotspotController {
  constructor(private readonly hotspotService: HotspotService) {}

  @Get('pools')
  @Roles(RoleName.TENANT_ADMIN, RoleName.MANAGER, RoleName.CASHIER)
  @ApiOperation({ summary: 'List IP pools from the connected MikroTik router' })
  @ApiResponse({ status: 200, description: 'List of IP pools' })
  async listIpPools(
    @TenantId() tenantId: string,
    @Param('deviceId') deviceId: string,
    @CurrentUser() currentUser: RequestUser,
  ) {
    return this.hotspotService.listIpPools(tenantId, deviceId, currentUser);
  }

  @Get('profiles')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List all Hotspot user profiles for the current tenant' })
  @ApiResponse({ status: 200, description: 'List of tenant profiles' })
  async listAllProfiles(
    @CurrentUser('tenantId') tenantId?: string,
    @CurrentUser() currentUser?: RequestUser,
  ) {
    return this.hotspotService.listAllProfiles(tenantId, currentUser);
  }

  @Post('profiles')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({ summary: 'Create a new Hotspot user profile for tenant' })
  @ApiResponse({ status: 201, description: 'Profile created' })
  async createProfile(
    @TenantId() tenantId: string,
    @Body() dto: CreateProfileDto,
    @CurrentUser() currentUser: RequestUser,
  ) {
    return this.hotspotService.createTenantProfile(tenantId, dto, currentUser);
  }

  @Patch('profiles/:profileId')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Update a Hotspot user profile' })
  @ApiResponse({ status: 200, description: 'Profile updated' })
  async updateProfile(
    @TenantId() tenantId: string,
    @Param('profileId') profileId: string,
    @Body() dto: UpdateProfileDto,
  ) {
    return this.hotspotService.updateTenantProfile(tenantId, profileId, dto);
  }

  @Delete('profiles/:profileId')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Delete a Hotspot user profile' })
  @ApiResponse({ status: 200, description: 'Profile deleted' })
  async deleteProfile(
    @TenantId() tenantId: string,
    @Param('profileId') profileId: string,
    @Query('syncToRouter') syncToRouterQuery?: string,
  ) {
    const syncToRouter = syncToRouterQuery !== 'false';
    return this.hotspotService.deleteTenantProfile(tenantId, profileId, syncToRouter);
  }

  @Get('sessions')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List live active Hotspot sessions across tenant routers' })
  @ApiResponse({ status: 200, type: HotspotActiveSessionsResponseDto, description: 'Enriched list of active sessions across all tenant routers' })
  async listAllSessions(
    @CurrentUser('tenantId') tenantId?: string,
    @Query('deviceId') deviceId?: string,
    @Query('search') search?: string,
  ) {
    return this.hotspotService.listAllActiveSessions(tenantId, deviceId, search);
  }

  @Post('sessions/:sessionId/kick')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Disconnect an active Hotspot session' })
  @ApiResponse({ status: 200, description: 'Session kicked' })
  async kickSession(
    @CurrentUser('tenantId') tenantId: string | undefined,
    @CurrentUser('id') userId: string | undefined,
    @Param('sessionId') sessionId: string,
    @Body('deviceId') deviceId?: string,
    @Body('username') username?: string,
    @Body('ipAddress') ipAddress?: string,
  ) {
    return this.hotspotService.kickTenantSession(tenantId, sessionId, deviceId, username, ipAddress, userId);
  }
}
