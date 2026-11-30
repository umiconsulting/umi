import { TableServiceRequestsService } from './table-service-requests.service';
import {
  Body,
  Controller,
  Get,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  ReviewPickupOrderRequest,
  ResolveTableService,
  type ReviewPickupOrderRequest as ReviewRequest,
} from '@umi/contract';
import { ZodValidationPipe } from '../../shared/http/zod-validation.pipe';
import { AuthGuard } from '../auth/auth.guard';
import { MerchantAccessGuard } from '../auth/merchant-access.guard';
import { EntitlementGuard } from '../auth/entitlement.guard';
import { RolesGuard } from '../auth/roles.guard';
import { RequireProduct } from '../auth/require-product.decorator';
import { RequirePermission } from '../auth/roles.decorator';
import { Merchant } from '../auth/current-user.decorator';
import { locationScopeFor } from '../auth/location-authority';
import type { MerchantAccess } from '../auth/auth.types';
import { PublicMenuOrdersService } from './public-menu-orders.service';

@Controller('api/merchants/:merchantId/orders')
@UseGuards(AuthGuard, MerchantAccessGuard, EntitlementGuard, RolesGuard)
@RequireProduct('dashboard')
@RequirePermission('kitchen.prepare')
export class PickupReviewController {
  constructor(
    private readonly orders: PublicMenuOrdersService,
    private readonly serviceRequests: TableServiceRequestsService,
  ) {}
  @Get('table-requests')
  @RequirePermission('kitchen.read')
  listTableRequests(
    @Merchant() access: MerchantAccess,
    @Query('locationId') locationId: string | undefined,
  ) {
    return this.serviceRequests.list(access.merchantId, locationScopeFor(access, locationId));
  }
  @Post('table-requests/:requestId/resolve')
  resolveTableRequest(
    @Merchant() access: MerchantAccess,
    @Param('requestId', new ParseUUIDPipe()) requestId: string,
    @Query('locationId') locationId: string | undefined,
    @Body(new ZodValidationPipe(ResolveTableService)) dto: { idempotencyKey: string },
  ) {
    return this.serviceRequests.resolve(
      access.merchantId,
      locationScopeFor(access, locationId),
      requestId,
      dto.idempotencyKey,
    );
  }

  @Post(':orderId/pickup-review')
  review(
    @Merchant() access: MerchantAccess,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Query('locationId') locationId: string | undefined,
    @Body(new ZodValidationPipe(ReviewPickupOrderRequest)) dto: ReviewRequest,
  ) {
    return this.orders.reviewPickup(
      access.merchantId,
      orderId,
      locationScopeFor(access, locationId),
      dto,
    );
  }
}
