import 'reflect-metadata';
import { NotFoundException } from '@nestjs/common';
import { CardsController } from './cards.controller';
import { RoleName } from '@mikrotik-saas/shared-types';

describe('CardsController — POST /cards/devices/:deviceId/sync', () => {
  let controller: CardsController;
  let cardsService: { syncCardsFromRouter: jest.Mock };

  beforeEach(() => {
    cardsService = {
      syncCardsFromRouter: jest.fn(),
    };
    controller = new CardsController(cardsService as any);
  });

  it('enforces cards:create permission and authorized roles on syncCardsFromRouter', () => {
    const permissions = Reflect.getMetadata(
      'permissions',
      CardsController.prototype.syncCardsFromRouter,
    );
    const roles = Reflect.getMetadata(
      'roles',
      CardsController.prototype.syncCardsFromRouter,
    );

    expect(permissions).toEqual(['cards:create']);
    expect(roles).toEqual(
      expect.arrayContaining([
        RoleName.SUPER_ADMIN,
        RoleName.OWNER,
        RoleName.TENANT_ADMIN,
        RoleName.ADMIN,
        RoleName.MANAGER,
      ]),
    );
    expect(roles).not.toContain(RoleName.CASHIER);
  });

  it('derives tenantId from authenticated user context and invokes syncCardsFromRouter', async () => {
    const summary = {
      success: true,
      snapshotId: 'snap-1',
      totalOnRouter: 2,
      importedCount: 1,
      updatedCount: 1,
      reconciledAbsentCount: 0,
    };
    cardsService.syncCardsFromRouter.mockResolvedValue(summary);

    const result = await controller.syncCardsFromRouter('auth-tenant-1', 'untrusted-header', 'dev-1');

    expect(cardsService.syncCardsFromRouter).toHaveBeenCalledWith('auth-tenant-1', 'dev-1');
    expect(result).toEqual(summary);
  });

  it('propagates NotFoundException when device belongs to another tenant or is deleted', async () => {
    cardsService.syncCardsFromRouter.mockRejectedValue(
      new NotFoundException({ code: 'DEVICE_NOT_FOUND', message: 'Device not found' }),
    );

    await expect(
      controller.syncCardsFromRouter('tenant-a', '', 'device-belonging-to-tenant-b'),
    ).rejects.toThrow(NotFoundException);
  });
});
