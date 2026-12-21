import type {
  FullRouterDiscoveryReport,
  PlannedCommandSpec,
  ResourceResolutionIssue,
  RouterCapabilities,
  RouterOsMajorFamily,
} from '../interfaces/auto-provisioning.interface';
import type { AutoProvisionConfigDto } from '../dto/auto-provisioning.dto';

export interface AdapterStageCommandInput {
  config: AutoProvisionConfigDto;
  discovery: FullRouterDiscoveryReport;
  capabilities: RouterCapabilities;
  startOrder: number;
  /**
   * Fail-closed collector: adapters push resource resolution issues here
   * (unknown discovery reads or explicit conflicts) instead of silently
   * planning blind creation commands. The planner turns these into blocked
   * reasons so an unresolved resource can never be executed.
   */
  resolutionIssues?: ResourceResolutionIssue[];
  /**
   * Non-blocking decision notices: a resource that was REUSED because its
   * live properties match the plan (possibly under a different name).
   * Surfaced to the operator as INFO warnings — never as a block, and never
   * as a silent no-op.
   */
  resourceNotices?: string[];
}

export interface IRouterOsAdapter {
  readonly family: RouterOsMajorFamily;

  buildWanCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildLanBridgeCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildIpAddressingCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildDhcpCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildDnsCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildFirewallCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildNatCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildWirelessCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildHotspotCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildUserProfileCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildQueueCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
  buildSchedulerAndSystemCommands(input: AdapterStageCommandInput): PlannedCommandSpec[];
}
