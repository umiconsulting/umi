import {
  Body,
  Controller,
  Get,
  HttpCode,
  Param,
  ParseUUIDPipe,
  Post,
  Query,
  UseGuards,
} from '@nestjs/common';
import {
  PublicMenuQuery,
  PublicPickupOrderStatusRequest,
  PlacePickupOrderRequest,
  type PublicMenuQuery as MenuQuery,
  type PlacePickupOrderRequest as PickupRequest,
} from '@umi/contract';
import { PublicMenuOrdersService } from './public-menu-orders.service';
import { ZodValidationPipe } from '../../shared/http/zod-validation.pipe';
import { Public } from '../auth/public.decorator';
import { TableOrderRateLimitGuard } from './table-order-rate-limit.guard';
import { TableOrderService } from './table-order.service';

@Public()
@UseGuards(TableOrderRateLimitGuard)
@Controller('api/public/menu')
export class PublicMenuController {
  constructor(
    private readonly menus: TableOrderService,
    private readonly orders: PublicMenuOrdersService,
  ) {}

  @Get(':handle')
  menu(
    @Param('handle') handle: string,
    @Query(new ZodValidationPipe(PublicMenuQuery)) query: MenuQuery,
  ) {
    return this.menus.publicMenu(handle, query.locationId);
  }
  @Post(':handle/orders')
  @HttpCode(201)
  placePickup(
    @Param('handle') handle: string,
    @Body(new ZodValidationPipe(PlacePickupOrderRequest)) dto: PickupRequest,
  ) {
    return this.orders.placePickup(handle, dto);
  }

  @Post(':handle/orders/:orderId/status')
  @HttpCode(200)
  status(
    @Param('handle') handle: string,
    @Param('orderId', new ParseUUIDPipe()) orderId: string,
    @Body(new ZodValidationPipe(PublicPickupOrderStatusRequest))
    dto: { receiptKey: string; locationId: string },
  ) {
    return this.orders.pickupStatus(handle, dto.locationId, orderId, dto.receiptKey);
  }
}
