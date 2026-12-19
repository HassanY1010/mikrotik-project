import { ApiPropertyOptional } from '@nestjs/swagger';
import { IsString, IsOptional, IsUUID, Matches, IsArray, IsBoolean, ValidateNested } from 'class-validator';
import { Type } from 'class-transformer';

export class PortalFileItemDto {
  @IsString()
  name: string;

  @IsString()
  content: string;

  @IsString()
  @IsOptional()
  encoding?: 'utf-8' | 'base64';
}

/**
 * Context binding of an operator's html-directory approval on an
 * UNKNOWN-owned Hotspot Server Profile. The server re-validates EVERY field
 * against its own session identity and the freshly resolved target right
 * before writing; any drift cancels the approval (fail-closed) and the
 * publish stops again with TARGET_SELECTION_REQUIRED.
 *
 * Clients never invent these values: they echo `plan.approvalBinding` from
 * the TARGET_SELECTION_REQUIRED response that showed them the dialog.
 */
export class HtmlDirectoryApprovalDto {
  @ApiPropertyOptional({ description: 'Router identity (connection host) the approval was granted for' })
  @IsString()
  routerIdentity: string;

  @ApiPropertyOptional({ description: 'Tenant of the session that granted the approval' })
  @IsString()
  tenantId: string;

  @ApiPropertyOptional({ description: 'Device (router record) of the session that granted the approval' })
  @IsString()
  deviceId: string;

  @ApiPropertyOptional({ description: 'Stable RouterOS .id of the approved Hotspot Server' })
  @IsString()
  serverId: string;

  @ApiPropertyOptional({ description: 'Name of the approved Hotspot Server' })
  @IsString()
  serverName: string;

  @ApiPropertyOptional({ description: 'Server Profile name the approval was granted for' })
  @IsString()
  profileName: string;

  @ApiPropertyOptional({ description: 'Stable RouterOS .id of that Server Profile' })
  @IsString()
  profileId: string;

  @ApiPropertyOptional({ description: 'html-directory value at the moment the operator approved' })
  @IsString()
  currentHtmlDirectory: string;

  @ApiPropertyOptional({ description: 'html-directory value the publish wants to write' })
  @IsString()
  desiredHtmlDirectory: string;
}

export class PublishPortalDto {
  @ApiPropertyOptional({ description: 'ID of the template to compile and publish' })
  @IsUUID('4', { message: 'templateId must be a valid UUID' })
  @IsOptional()
  templateId?: string;

  @ApiPropertyOptional({
    description: 'Target directory name on the router',
    example: 'hotspot',
    default: 'hotspot',
  })
  @IsString()
  @Matches(/^[a-zA-Z0-9_-]+$/, { message: 'directoryName must be alphanumeric (no spaces or slashes)' })
  @IsOptional()
  directoryName?: string = 'hotspot';

  @ApiPropertyOptional({
    description: 'HotSpot Server Profile to assign html-directory to. Leave empty to auto-discover the profile bound to the enabled Hotspot server.',
    example: 'hsp-sudafi',
  })
  @IsString()
  @IsOptional()
  applyToProfile?: string;

  @ApiPropertyOptional({
    description: 'Client-network interface of the Hotspot server (e.g. bridge-local). Used to disambiguate multiple Hotspot servers.',
    example: 'bridge-local',
  })
  @IsString()
  @IsOptional()
  clientInterface?: string;

  @ApiPropertyOptional({
    description:
      'Explicit Hotspot server name to target. Used by the Smart Legacy Reconciliation disambiguation dialog ("pick another"). Only narrows the candidate set — it never widens it.',
    example: 'hs-sudafi',
  })
  @IsString()
  @IsOptional()
  applyToServer?: string;

  @ApiPropertyOptional({
    description:
      'Explicit human approval to switch html-directory on a Hotspot Server Profile whose ownership could NOT be proven by the provenance layer. Without it the publish stops with TARGET_SELECTION_REQUIRED and changes nothing. The approval only takes effect together with htmlDirectoryApproval (context binding) and only while every bound value still matches the live state.',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  htmlDirectoryConfirmed?: boolean;

  @ApiPropertyOptional({
    description:
      'Context binding of htmlDirectoryConfirmed: the exact router/tenant/device/server/profile/html-directory values the operator saw and approved (echoed from plan.approvalBinding). Any mismatch with the live state at write time voids the approval — TARGET_SELECTION_REQUIRED is raised again and nothing is written.',
    type: HtmlDirectoryApprovalDto,
  })
  @ValidateNested()
  @Type(() => HtmlDirectoryApprovalDto)
  @IsOptional()
  htmlDirectoryApproval?: HtmlDirectoryApprovalDto;

  @ApiPropertyOptional({
    description: 'Custom portal files imported from user device (HTML, CSS, JS, images)',
    type: [PortalFileItemDto],
  })
  @IsArray()
  @ValidateNested({ each: true })
  @Type(() => PortalFileItemDto)
  @IsOptional()
  files?: PortalFileItemDto[];

  @ApiPropertyOptional({
    description: 'Explicit user confirmation to overwrite existing files in the hotspot directory',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  overwriteConfirmed?: boolean;

  @ApiPropertyOptional({ description: 'Theme preset to compile if templateId not specified', example: 'MODERN_DARK' })
  @IsString()
  @IsOptional()
  themePreset?: string;

  @ApiPropertyOptional({ description: 'Custom network name to display on the portal', example: 'شبكة ستارلينك' })
  @IsString()
  @IsOptional()
  networkName?: string;

  @ApiPropertyOptional({ description: 'Login method (VOUCHER, USER_PASS, or BOTH)', example: 'VOUCHER' })
  @IsString()
  @IsOptional()
  loginMethod?: string;

  @ApiPropertyOptional({ description: 'Custom title to display on the portal' })
  @IsString()
  @IsOptional()
  title?: string;

  @ApiPropertyOptional({ description: 'Custom subtitle to display on the portal' })
  @IsString()
  @IsOptional()
  subtitle?: string;

  @ApiPropertyOptional({ description: 'Custom footer text to display on the portal' })
  @IsString()
  @IsOptional()
  footerText?: string;

  @ApiPropertyOptional({
    description: 'Only compile portal files and return them without attempting direct cloud router upload (used for local phone LAN deployment)',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  compileOnly?: boolean;
}
