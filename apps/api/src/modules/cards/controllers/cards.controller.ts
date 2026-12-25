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
  ParseIntPipe,
  DefaultValuePipe,
} from '@nestjs/common';
import { ApiTags, ApiOperation, ApiResponse, ApiBearerAuth, ApiQuery } from '@nestjs/swagger';
import {
  CardsService,
  CardBatchSummary,
  CardItemResponse,
  BulkDeleteResult,
  BulkActivateResult,
  BulkDisableResult,
  CardDetailResponse,
} from '../services/cards.service';
import { CreateBatchDto } from '../dto/create-batch.dto';
import { MarkBatchLocalSyncedDto } from '../dto/mark-batch-local-synced.dto';
import { UpdateCardStatusDto } from '../dto/update-card-status.dto';
import { BulkDeleteCardsDto } from '../dto/bulk-delete-cards.dto';
import { BulkActivateCardsDto } from '../dto/bulk-activate-cards.dto';
import { BulkDisableCardsDto } from '../dto/bulk-disable-cards.dto';
import { JwtAuthGuard } from '../../../core/guards/jwt-auth.guard';
import { TenantGuard } from '../../../core/multi-tenancy/tenant.guard';
import { RolesGuard } from '../../../core/guards/roles.guard';
import { PermissionsGuard } from '../../../core/guards/permissions.guard';
import { Roles } from '../../../core/decorators/roles.decorator';
import { RequirePermissions } from '../../../core/decorators/permissions.decorator';
import { TenantId } from '../../../core/decorators/tenant-id.decorator';
import { CurrentUser } from '../../../core/decorators/current-user.decorator';
import { RoleName } from '@mikrotik-saas/shared-types';

@ApiTags('cards')
@ApiBearerAuth('access-token')
@UseGuards(JwtAuthGuard, TenantGuard, RolesGuard, PermissionsGuard)
@Controller('cards')
export class CardsController {
  constructor(private readonly cardsService: CardsService) {}

  @Get('quota')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Get current card generation quota and usage for tenant' })
  @ApiResponse({ status: 200, description: 'Quota details' })
  async getQuota(
    @CurrentUser('role') userRole?: string,
    @CurrentUser('tenantId') userTenantId?: string,
    @TenantId() headerTenantId?: string,
  ) {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.getTenantQuota(effectiveTenantId, userRole);
  }

  @Get()
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List all cards with filters for status, search, and profiles' })
  @ApiQuery({ name: 'status', required: false, type: String })
  @ApiQuery({ name: 'search', required: false, type: String })
  @ApiQuery({ name: 'profileId', required: false, type: String })
  @ApiQuery({ name: 'deviceId', required: false, type: String })
  @ApiQuery({ name: 'batchId', required: false, type: String })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'List of cards' })
  async findAll(
    @CurrentUser('tenantId') userTenantId?: string,
    @TenantId() headerTenantId?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('profileId') profileId?: string,
    @Query('deviceId') deviceId?: string,
    @Query('batchId') batchId?: string,
    @Query('source') source?: string,
    @Query('limit') limit?: number,
    @Query('page') page?: number,
  ) {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.findAllCards(effectiveTenantId, {
      status,
      search,
      profileId,
      deviceId,
      batchId,
      source,
      limit,
      page,
    });
  }

  @Post('batches')
  @RequirePermissions('cards:generate')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.CREATED)
  @ApiOperation({
    summary: 'Generate a new batch of prepaid Hotspot cards and provision on MikroTik',
  })
  @ApiResponse({ status: 201, description: 'Batch generated successfully' })
  async createBatch(
    @CurrentUser('tenantId') tenantId?: string,
    @CurrentUser('id') userId?: string,
    @Body() dto?: CreateBatchDto,
  ) {
    return this.cardsService.createBatch(tenantId, userId, dto!);
  }

  @Get('batches')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List all card batches for tenant' })
  @ApiQuery({ name: 'deviceId', required: false, type: String })
  @ApiResponse({ status: 200, description: 'List of batches' })
  async listBatches(
    @CurrentUser('tenantId') tenantId?: string,
    @Query('deviceId') deviceId?: string,
  ) {
    return this.cardsService.listBatches(tenantId ?? '', deviceId);
  }

  @Get('batches/:id')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Get details and summary statistics of a specific card batch' })
  @ApiResponse({ status: 200, description: 'Batch statistics' })
  @ApiResponse({ status: 404, description: 'Batch not found' })
  async getBatchById(
    @Param('id') id: string,
    @CurrentUser('tenantId') tenantId?: string,
  ): Promise<CardBatchSummary> {
    return this.cardsService.getBatchById(tenantId ?? '', id);
  }

  @Get('batches/:id/cards')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'List paginated cards in a batch' })
  @ApiQuery({ name: 'page', required: false, type: Number })
  @ApiQuery({ name: 'limit', required: false, type: Number })
  @ApiResponse({ status: 200, description: 'Paginated card records' })
  async listCardsInBatch(
    @Param('id') id: string,
    @CurrentUser('tenantId') tenantId?: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query('limit', new DefaultValuePipe(50), ParseIntPipe) limit: number = 50,
  ): Promise<{ data: CardItemResponse[]; total: number; page: number; limit: number }> {
    return this.cardsService.listCardsInBatch(tenantId ?? '', id, page, limit);
  }

  @Post('batches/:id/sync')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @ApiOperation({ summary: 'Re-sync all pending or failed cards in batch to the MikroTik router' })
  @ApiResponse({ status: 200, description: 'Sync completed' })
  async syncBatchToRouter(
    @Param('id') id: string,
    @CurrentUser('tenantId') tenantId?: string,
  ) {
    return this.cardsService.syncBatchToRouter(tenantId ?? '', id);
  }

  @Post('batches/:id/mark-local-synced')
  @RequirePermissions('cards:generate')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Record local LAN router provisioning results for a generated card batch' })
  @ApiResponse({ status: 200, description: 'Batch local sync state updated' })
  async markBatchLocalSynced(
    @Param('id') id: string,
    @CurrentUser('tenantId') userTenantId?: string,
    @TenantId() headerTenantId?: string,
    @Body() dto?: MarkBatchLocalSyncedDto,
  ) {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.markBatchLocalSynced(effectiveTenantId, id, dto ?? {});
  }

  @Patch(':id/status')
  @RequirePermissions('cards:disable')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Update card status (e.g. DISABLE or RE-ENABLE) and sync to router' })
  @ApiResponse({ status: 200, description: 'Card status updated' })
  @ApiResponse({ status: 400, description: 'Invalid status transition' })
  async updateCardStatus(
    @TenantId() headerTenantId: string,
    @CurrentUser('tenantId') userTenantId: string,
    @Param('id') id: string,
    @Body() dto: UpdateCardStatusDto,
  ): Promise<CardItemResponse> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.updateCardStatus(effectiveTenantId, id, dto);
  }

  @Post('bulk-delete')
  @RequirePermissions('cards:delete')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Bulk delete cards from database and remove hotspot users from MikroTik routers',
  })
  @ApiResponse({ status: 200, description: 'Bulk deletion summary' })
  async bulkDeleteCards(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Body() dto: BulkDeleteCardsDto,
  ): Promise<BulkDeleteResult> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.bulkDeleteCards(effectiveTenantId, dto);
  }

  @Post('devices/:deviceId/sync')
  @RequirePermissions('cards:create')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Synchronize Hotspot users from a MikroTik router into SudaFi cards',
  })
  @ApiResponse({ status: 200, description: 'Cards synchronization summary' })
  async syncCardsFromRouter(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Param('deviceId') deviceId: string,
  ) {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.syncCardsFromRouter(effectiveTenantId, deviceId);
  }

  @Post('bulk-activate')
  @RequirePermissions('cards:disable')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Bulk activate cards on database and enable/provision hotspot users on MikroTik routers',
  })
  @ApiResponse({ status: 200, description: 'Bulk activation summary' })
  async bulkActivateCards(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Body() dto: BulkActivateCardsDto,
  ): Promise<BulkActivateResult> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.bulkActivateCards(effectiveTenantId, dto);
  }

  @Post('bulk-disable')
  @RequirePermissions('cards:disable')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Bulk disable cards on MikroTik routers and database',
  })
  @ApiResponse({ status: 200, description: 'Bulk disable summary' })
  async bulkDisableCards(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Body() dto: BulkDisableCardsDto,
  ): Promise<BulkDisableResult> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.bulkDisableCards(effectiveTenantId, dto);
  }

  @Get('matching-ids')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
    RoleName.CASHIER,
  )
  @ApiOperation({ summary: 'Get all card IDs matching query filter for bulk selection' })
  @ApiResponse({ status: 200, description: 'List of matching card IDs' })
  async getMatchingCardIds(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('profileId') profileId?: string,
    @Query('deviceId') deviceId?: string,
    @Query('batchId') batchId?: string,
  ): Promise<{ cardIds: string[] }> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.findMatchingCardIds(effectiveTenantId, {
      status,
      search,
      profileId,
      deviceId,
      batchId,
    });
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
  @ApiOperation({ summary: 'Get full details and live consumption of a specific card' })
  @ApiResponse({ status: 200, description: 'Card details' })
  @ApiResponse({ status: 404, description: 'Card not found' })
  async getCardById(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Param('id') id: string,
  ): Promise<CardDetailResponse> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.getCardById(effectiveTenantId, id);
  }

  @Post('retry-pending-deletions')
  @RequirePermissions('cards:delete')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Retry deleting pending cards from MikroTik routers that were offline',
  })
  @ApiResponse({ status: 200, description: 'Summary of retried deletions' })
  async retryPendingDeletions(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Query('deviceId') deviceId?: string,
  ): Promise<{ processedCount: number; cleanedCount: number; stillPendingCount: number }> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.retryPendingDeletions(effectiveTenantId, deviceId);
  }

  @Post('reconcile-expirations')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({
    summary: 'Reconcile expired cards, disable them on MikroTik, and kick active sessions',
  })
  @ApiResponse({ status: 200, description: 'Summary of reconciled expirations' })
  async reconcileExpirations(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Query('deviceId') deviceId?: string,
  ) {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.checkAndExpireCards(effectiveTenantId, deviceId);
  }

  @Delete(':id')
  @Roles(
    RoleName.SUPER_ADMIN,
    RoleName.OWNER,
    RoleName.TENANT_ADMIN,
    RoleName.ADMIN,
    RoleName.MANAGER,
  )
  @HttpCode(HttpStatus.OK)
  @ApiOperation({ summary: 'Delete a single card by ID and remove user from MikroTik' })
  @ApiResponse({ status: 200, description: 'Card deleted successfully' })
  async deleteCard(
    @CurrentUser('tenantId') userTenantId: string,
    @TenantId() headerTenantId: string,
    @Param('id') id: string,
  ): Promise<{ success: boolean; message: string; mikrotikRemoved: boolean; pendingRouterDeletion?: boolean }> {
    const effectiveTenantId = userTenantId || headerTenantId || '';
    return this.cardsService.deleteSingleCard(effectiveTenantId, id);
  }
}

