import { Module } from '@nestjs/common';
import { PortalController } from './portal.controller';
import { PortalService } from './portal.service';
import { PortalCompilerService } from './portal-compiler.service';
import { HOTSPOT_PAGE_PROBE, HttpHotspotPageProbe } from './hotspot-page-probe';
import { DevicesModule } from '../devices/devices.module';
import { AgentModule } from '../agent/agent.module';

@Module({
  imports: [DevicesModule, AgentModule],
  controllers: [PortalController],
  providers: [
    PortalService,
    PortalCompilerService,
    // Optional stage: proves the login page answers over HTTP. Without it the
    // `pageServedOverHttp` verification stage stays NOT_TESTED (never a pass).
    { provide: HOTSPOT_PAGE_PROBE, useClass: HttpHotspotPageProbe },
  ],
  exports: [PortalService, PortalCompilerService],
})
export class PortalModule {}
