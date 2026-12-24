import {
  IsBoolean,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
} from 'class-validator';
import { Type } from 'class-transformer';
import { ApiProperty, ApiPropertyOptional } from '@nestjs/swagger';
import { VALIDITY_DURATION_REGEX } from '../../../common/utils/validity-duration.util';

export class CreateBatchDto {
  @ApiPropertyOptional({ description: 'Target MikroTik Device ID (UUID)' })
  @IsUUID()
  @IsOptional()
  deviceId?: string;

  @ApiProperty({ description: 'Target Hotspot Profile ID (UUID)' })
  @IsUUID()
  @IsNotEmpty()
  profileId!: string;

  @ApiPropertyOptional({
    description: 'Number of cards to generate in this batch (1-5000)',
    example: 100,
    default: 100,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  @IsOptional()
  totalCards?: number;

  @ApiPropertyOptional({ description: 'Alias for totalCards (quantity)', example: 100 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(5000)
  @IsOptional()
  quantity?: number;

  @ApiPropertyOptional({ description: 'Optional prefix for code (e.g. "N")', example: 'N' })
  @IsString()
  @MaxLength(10)
  @IsOptional()
  prefix?: string;

  @ApiPropertyOptional({ description: 'Length of random code', example: 8, default: 8 })
  @Type(() => Number)
  @IsInt()
  @Min(4)
  @Max(16)
  @IsOptional()
  length?: number;

  @ApiPropertyOptional({ description: 'Alias for length (codeLength)', example: 8 })
  @Type(() => Number)
  @IsInt()
  @Min(4)
  @Max(16)
  @IsOptional()
  codeLength?: number;

  @ApiPropertyOptional({
    description: 'Code pattern type',
    enum: ['NUMERIC', 'ALPHANUMERIC', 'ALPHABETIC', 'HEX'],
    default: 'NUMERIC',
  })
  @IsIn(['NUMERIC', 'ALPHANUMERIC', 'ALPHABETIC', 'HEX'])
  @IsOptional()
  pattern?: 'NUMERIC' | 'ALPHANUMERIC' | 'ALPHABETIC' | 'HEX';

  @ApiPropertyOptional({
    description: 'Length of separate password (if not single credential)',
    example: 4,
    default: 4,
  })
  @Type(() => Number)
  @IsInt()
  @Min(4)
  @Max(16)
  @IsOptional()
  passwordLength?: number;

  @ApiPropertyOptional({
    description: 'Password pattern type (if not single credential)',
    enum: ['NUMERIC', 'ALPHANUMERIC', 'ALPHABETIC', 'HEX', 'NONE'],
    default: 'NUMERIC',
  })
  @IsIn(['NUMERIC', 'ALPHANUMERIC', 'ALPHABETIC', 'HEX', 'NONE'])
  @IsOptional()
  passwordPattern?: 'NUMERIC' | 'ALPHANUMERIC' | 'ALPHABETIC' | 'HEX' | 'NONE';

  @ApiPropertyOptional({ description: 'Selling price per card in tenant currency', example: 500 })
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @IsOptional()
  price?: number;

  @ApiPropertyOptional({ description: 'Validity duration in days once activated', example: 30 })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  validityDays?: number;

  @ApiPropertyOptional({
    description: 'RouterOS session time limit (e.g. "1m", "1h", "1d")',
    example: '1h',
  })
  @IsString()
  @IsOptional()
  @Matches(VALIDITY_DURATION_REGEX, {
    message: 'مدة الصلاحية / الجلسة يجب أن تكون رقماً صحيحاً موجباً متبوعاً بوحدة m (دقيقة) أو h (ساعة) أو d (يوم)، مثل 1m أو 1h أو 1d',
  })
  timeLimit?: string;

  @ApiPropertyOptional({
    description: 'Explicit duration mode: MINUTE, HOUR, DAY, or OPEN',
    enum: ['MINUTE', 'HOUR', 'DAY', 'OPEN'],
  })
  @IsIn(['MINUTE', 'HOUR', 'DAY', 'OPEN'])
  @IsOptional()
  durationMode?: 'MINUTE' | 'HOUR' | 'DAY' | 'OPEN';

  @ApiPropertyOptional({
    description: 'Positive integer duration value for MINUTE, HOUR, or DAY modes',
    example: 10,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(36500)
  @IsOptional()
  durationValue?: number;

  @ApiPropertyOptional({
    description: 'Data limit quota in Megabytes (e.g. 1024 for 1GB)',
    example: 1024,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @IsOptional()
  dataLimitMb?: number;

  @ApiPropertyOptional({
    description: 'Explicit data quota mode: MB, GB, or OPEN',
    enum: ['MB', 'GB', 'OPEN'],
  })
  @IsIn(['MB', 'GB', 'OPEN'])
  @IsOptional()
  quotaMode?: 'MB' | 'GB' | 'OPEN';

  @ApiPropertyOptional({
    description: 'Positive integer data quota value for MB or GB modes',
    example: 500,
  })
  @Type(() => Number)
  @IsInt()
  @Min(1)
  @Max(1048576)
  @IsOptional()
  quotaValue?: number;

  @ApiPropertyOptional({
    description:
      'If true, card username equals card password (PIN-only login). If false, separate PIN is generated.',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  singleUserPin?: boolean;

  @ApiPropertyOptional({
    description: 'Alias for singleUserPin (singleCredential)',
    default: false,
  })
  @IsBoolean()
  @IsOptional()
  singleCredential?: boolean;

  @ApiPropertyOptional({
    description: 'Visual theme preset for cards in this batch (e.g. FOOTBALL, EID_MUBARAK, TURQUOISE)',
    default: 'FOOTBALL',
  })
  @IsString()
  @IsOptional()
  themePreset?: string;

  @ApiPropertyOptional({
    description: 'Card Template ID (UUID) for custom layout and theme',
  })
  @IsString()
  @IsOptional()
  templateId?: string;

  @ApiPropertyOptional({
    description: 'Alias for templateId (cardTemplateId)',
  })
  @IsString()
  @IsOptional()
  cardTemplateId?: string;

  @ApiPropertyOptional({
    description: 'Optional notes or batch description',
  })
  @IsString()
  @MaxLength(500)
  @IsOptional()
  notes?: string;

  @ApiPropertyOptional({
    description: 'Whether to immediately provision cards on the MikroTik router',
    default: true,
  })
  @IsBoolean()
  @IsOptional()
  syncToRouter?: boolean;
}
