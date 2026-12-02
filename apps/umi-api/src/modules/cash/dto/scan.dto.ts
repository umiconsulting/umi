import { Transform } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  IsUUID,
  Max,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

/**
 * The four actions the register can commit. Under the single-cycle policy,
 * REDEEM_BASE consumes the base tier visits and REDEEM consumes the top tier
 * visits for the cycle reward. At the top threshold, either action selects one
 * reward from the same entitlement. Disabled merchants retain their existing
 * ladder behavior.
 */
const ACTIONS = ['VISIT', 'REDEEM', 'REDEEM_BASE', 'BIRTHDAY_REDEEM'] as const;
type ScanAction = (typeof ACTIONS)[number];

export class ScanDto {
  @IsString()
  qrPayload!: string;

  @IsOptional()
  @IsIn(ACTIONS)
  action?: ScanAction;

  @IsOptional()
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(3)
  @IsIn(ACTIONS, { each: true })
  actions?: ScanAction[];

  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(50)
  redeemQuantity?: number;

  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(200)
  externalReceiptNumber?: string;

  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(200)
  idempotencyKey?: string;
}

/**
 * Preview takes only the identifier. It performs no action, so it carries none:
 * the register decides what to commit AFTER staff read what came back.
 */
export class ScanPreviewDto {
  @IsString()
  qrPayload!: string;
}

/**
 * A manual bulk stamp credit. The cap is 50 because a migrating customer may
 * carry a couple of full cards' worth, and a fat-fingered entry should not be
 * able to mint more. `merchant.loyalty_visit.stamps` carries the same CHECK, so
 * the bound holds even if a caller reaches the database another way.
 *
 * The card is named by id, not by a scanned code: the register has already
 * previewed the card, so staff are crediting a customer they have identified.
 */
export class ScanSealsDto {
  @IsUUID()
  cardId!: string;

  @IsInt()
  @Min(1)
  @Max(50)
  seals!: number;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  note?: string;

  /**
   * Makes a retried credit land once. Short keys are refused because the whole
   * guarantee rests on the key being unguessably unique per action.
   */
  @Transform(({ value }: { value: unknown }) => {
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    return trimmed.length > 0 ? trimmed : undefined;
  })
  @IsOptional()
  @IsString()
  @MinLength(8)
  @MaxLength(200)
  idempotencyKey?: string;
}
