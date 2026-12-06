import {
  Controller, Get, Post, Put, Body, Param, Query, BadRequestException,
  UseGuards, Logger, DefaultValuePipe, ParseIntPipe,
  Headers, Req, UnauthorizedException
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { OrdersService } from './orders.service';
import { JwtAuthGuard, CurrentUser, Roles, RolesGuard } from '../../common/decorators';
import { User, UserRole } from '../users/schemas/user.schema';
import { OrderStatus } from './schemas/order.schema';

@ApiTags('Orders')
@Controller('orders')
export class OrdersController {
  private readonly logger = new Logger(OrdersController.name);

  constructor(private readonly ordersService: OrdersService) {}

  @Post('preflight')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Check an order before paying: pharmacy rules, age gates, expired stock' })
  preflight(@CurrentUser() user: User, @Body() body: any) {
    return this.ordersService.preflight((user._id as unknown) as string, body);
  }

  @Get(':id/payout-audit')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'What the vendor was credited, reversed and net for this order' })
  payoutAudit(@Param('id') id: string) {
    return this.ordersService.payoutAudit(id);
  }

  @Post(':id/adjust-unavailable')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Remove items a shop could not supply, refund the customer and reduce the vendor payout' })
  adjustUnavailable(
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: {
      adjustments: Array<{ index?: number; name?: string; quantity?: number }>;
      refundAmount?: number;
      vendorAmount?: number;
    },
  ) {
    return this.ordersService.adjustUnavailableItems(
      id,
      body?.adjustments,
      String(user._id),
      Number(body?.refundAmount) || 0,
      body?.vendorAmount === undefined || body?.vendorAmount === null || body?.vendorAmount === ('' as any)
        ? undefined
        : Number(body.vendorAmount),
    );
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Place a new order' })
  create(@CurrentUser() user: User, @Body() body: any, @Req() req?: any) {
    this.logger.log(`create() called by user=${user._id}`);
    return this.ordersService.create((user._id as unknown) as string, body, req);
  }

  private isValidBarterKey(apiKey: string): boolean {
    const validKeys = [
      process.env.BARTER_API_KEY,
      process.env.BARTER_SECRET_KEY,
      'barter_secret_123',
    ].filter(Boolean);
    return !!apiKey && validKeys.includes(apiKey);
  }

  /**
   * Places an order on a customer's behalf.
   *
   * Support takes orders by phone — a student who cannot complete checkout, or a custom
   * errand arranged during a call. The order must belong to the customer, not to the
   * admin, or the customer never sees it, cannot track it, and cannot be refunded.
   */
  @Post('admin/place')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: place an order for a customer' })
  async placeForCustomer(@Body() body: any, @CurrentUser() admin: User) {
    const customerId = String(body?.customerId || '').trim();
    if (!customerId) {
      throw new BadRequestException('customerId is required');
    }

    this.logger.log(`placeForCustomer() admin=${admin?._id} customer=${customerId}`);

    const { customerId: _ignored, ...payload } = body;
    // The order is created as the customer, so attribution, tracking and refunds all work
    // exactly as if they had checked out themselves.
    return this.ordersService.create(customerId, payload);
  }


  /**
   * A normal (vendor) order, priced by the server.
   *
   * The student checkout sends a fully computed payload — subtotal, fees, packaging,
   * total — because the customer sees those numbers before paying. An admin typing an
   * order by phone must not be trusted with them, so the price is derived here from the
   * product catalogue and the vendor's own delivery fee.
   */
  @Post('admin/place-vendor')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin: place a vendor order for a customer' })
  async placeVendorOrderForCustomer(@Body() body: any, @CurrentUser() admin: User) {
    const customerId = String(body?.customerId || '').trim();
    const vendorId = String(body?.vendorId || '').trim();
    const lines: Array<{ productId: string; quantity?: number }> = Array.isArray(body?.items) ? body.items : [];

    if (!customerId) throw new BadRequestException('customerId is required');
    if (!vendorId) throw new BadRequestException('vendorId is required');
    if (!lines.length) throw new BadRequestException('At least one item is required');

    this.logger.log(
      `placeVendorOrderForCustomer() admin=${admin?._id} customer=${customerId} vendor=${vendorId} lines=${lines.length}`,
    );

    return this.ordersService.createVendorOrderForAdmin(customerId, vendorId, lines, {
      deliveryAddress: body?.deliveryAddress,
      recipientName: body?.recipientName,
      recipientPhone: body?.recipientPhone,
      notes: body?.notes,
    });
  }

  @Post('webhook/barter')
  @ApiOperation({ summary: 'Webhook to create an errand from Barter' })
  createFromBarterWebhook(@Body() body: any, @Headers('x-api-key') apiKey: string) {
    this.logger.log(`createFromBarterWebhook() called`);
    if (!this.isValidBarterKey(apiKey)) {
      throw new UnauthorizedException('Invalid API Key');
    }
    return this.ordersService.createFromBarter(body);
  }

  @Post('webhook/negotiation/accept')
  @ApiOperation({ summary: 'Webhook to accept a negotiation from Barter' })
  async acceptBarterNegotiationWebhook(@Body() body: { orderId: string, bidId: string }, @Headers('x-api-key') apiKey: string) {
    this.logger.log(`acceptBarterNegotiationWebhook() called`);
    if (!this.isValidBarterKey(apiKey)) {
      throw new UnauthorizedException('Invalid API Key');
    }
    
    // In Barter flow, the order was created under a specific Admin/Customer ID.
    // We fetch the order to get that ID to bypass the authorization check in acceptBid.
    const order = await this.ordersService.findById(body.orderId);
    if (!order) throw new UnauthorizedException('Order not found');

    return this.ordersService.acceptBid(body.orderId, body.bidId, order.customer._id.toString());
  }

  @Post('webhook/negotiation/counter')
  @ApiOperation({ summary: 'Webhook to counter a negotiation from Barter' })
  async counterBarterNegotiationWebhook(@Body() body: { orderId: string, bidId: string, counterAmount: number }, @Headers('x-api-key') apiKey: string) {
    this.logger.log(`counterBarterNegotiationWebhook() called with amount=${body.counterAmount}`);
    if (!this.isValidBarterKey(apiKey)) {
      throw new UnauthorizedException('Invalid API Key');
    }
    
    const order = await this.ordersService.findById(body.orderId);
    if (!order) throw new UnauthorizedException('Order not found');

    return this.ordersService.counterBid(body.orderId, body.bidId, order.customer._id.toString(), body.counterAmount, 'student');
  }

  @Post('webhook/dispute')
  @ApiOperation({ summary: 'Webhook to set order to disputed from Barter' })
  async disputeWebhook(@Body() body: { orderId: string }, @Headers('x-api-key') apiKey: string) {
    this.logger.log(`disputeWebhook() called for order=${body.orderId}`);
    if (!this.isValidBarterKey(apiKey)) {
      throw new UnauthorizedException('Invalid API Key');
    }
    
    return this.ordersService.setOrderDisputed(body.orderId);
  }

  @Get('batch/status')
  @ApiOperation({ summary: 'Get current batch delivery window status' })
  getBatchStatus() {
    this.logger.log(`getBatchStatus() called`);
    return this.ordersService.getBatchStatus();
  }
  @Get('calculate-fee')
  @ApiOperation({ summary: 'Calculate delivery fee dynamically using Mapbox' })
  async calculateFee(
    @Query('vendorId') vendorId: string,
    @Query('deliveryAddress') deliveryAddress: string,
    @Query('customerId') customerId?: string,
    @Query('deliveryLocation') deliveryLocation?: string,
  ) {
    this.logger.log(`calculateFee() vendorId=${vendorId} deliveryAddress=${deliveryAddress}`);
    try {
      const fee = await this.ordersService.calculateDynamicFee(vendorId, customerId || '', deliveryAddress, deliveryLocation);
      return { success: true, deliveryFee: fee };
    } catch (err: any) {
      this.logger.error(`calculateFee() fallback error: ${err.message}`);
      return { success: true, deliveryFee: 350 };
    }
  }

  @Get('mine')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get my orders (as customer)' })
  getMyOrders(
    @CurrentUser() user: User,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number = 20,
    @Req() req?: any,
  ) {
    this.logger.log(`getMyOrders() called by user=${user._id} page=${page} limit=${limit}`);
    return this.ordersService.getCustomerOrders((user._id as unknown) as string, page, limit, req);
  }

  // @Get('vendor/mine')
  // @UseGuards(JwtAuthGuard)
  // @ApiBearerAuth()
  // @ApiOperation({ summary: 'Get orders for the logged-in vendor' })
  // async getMyVendorOrders(
  //   @CurrentUser() user: any,
  //   @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
  //   @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number = 10,
  //   @Query('status') status?: OrderStatus,
  //   @Query('vendorId') vendorId?: string,
  // ) {
  //   const ownerId = user._id.toString();
  //   this.logger.log(`getMyVendorOrders() ownerId=${ownerId} status=${status} vendorId=${vendorId} page=${page} limit=${limit}`);

  //   const result = await this.ordersService.findByVendorOwner(ownerId, status, page, limit, vendorId);
  //   this.logger.log(`getMyVendorOrders() returning ${result.total} orders for ownerId=${ownerId}`);
  //   return result;
  // }

  @Get('vendor/mine')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
@ApiOperation({ summary: 'Get orders for the logged-in vendor' })
async getMyVendorOrders(
  @CurrentUser() user: any,
  @Query('status') status?: OrderStatus,
  @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
  @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number = 10,
  @Req() req?: any,
) {
  this.logger.log(`getMyVendorOrders() user=${user._id}`);
  return this.ordersService.findByVendorOwner(user._id.toString(), status, page, limit, undefined, req);
}

  @Get('vendor/:vendorId')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get orders for a vendor' })
  getVendorOrders(
    @Param('vendorId') vendorId: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number = 20,
    @Query('status') status?: OrderStatus,
    @Req() req?: any,
  ) {
    this.logger.log(`getVendorOrders() vendorId=${vendorId} status=${status} page=${page} limit=${limit}`);
    return this.ordersService.getVendorOrders(vendorId, status, page, limit, req);
  }

  @Get('available')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get available orders for erranders' })
  getAvailableOrders(@Req() req?: any) {
    this.logger.log(`getAvailableOrders() called`);
    return this.ordersService.getAvailableOrders(req);
  }

  @Get('errander')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get errander delivery history' })
  getErranderOrders(@CurrentUser() user: User, @Req() req?: any) {
    this.logger.log(`getErranderOrders() called by user=${user._id}`);
    return this.ordersService.getErranderOrders((user._id as unknown) as string, req);
  }

  @Get('stats')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get order statistics (admin)' })
  getStats(@Req() req?: any) {
    this.logger.log(`getStats() called`);
    return this.ordersService.getStats(req);
  }

  @Post(':id/otp/:type')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Generate and send OTP for pickup or delivery' })
  sendOtp(
    @Param('id') id: string, 
    @Param('type') type: 'pickup' | 'delivery',
    @CurrentUser() user: User
  ) {
    this.logger.log(`sendOtp() id=${id} type=${type} user=${user._id}`);
    return this.ordersService.generateAndSendOtp(id, type, user._id.toString());
  }

  @Post(':id/otp/:type/voice')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Explicitly send OTP via Voice Call' })
  sendVoiceOtp(
    @Param('id') id: string, 
    @Param('type') type: 'pickup' | 'delivery',
    @CurrentUser() user: User
  ) {
    this.logger.log(`sendVoiceOtp() id=${id} type=${type} user=${user._id}`);
    return this.ordersService.resendOtpWithVoice(id, type, user._id.toString());
  }

  @Post(':id/verify-otp')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Verify OTP for pickup or delivery' })
  async verifyOtp(
    @Param('id') id: string,
    @Body('otp') otp: string,
    @Body('type') type: 'pickup' | 'delivery'
  ) {
    this.logger.log(`verifyOtp() id=${id} type=${type}`);
    const isValid = await this.ordersService.verifyOtp(id, otp, type);
    return { isValid };
  }

  @Post(':id/ping')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ping another participant in the order (e.g. rider pings student)' })
  async pingParticipant(
    @Param('id') id: string,
    @Body('target') target: 'customer' | 'vendor' | 'errander',
    @Body('message') message: string,
    @CurrentUser() user: User
  ) {
    this.logger.log(`pingParticipant() id=${id} target=${target} message=${message} user=${user._id}`);
    return this.ordersService.pingParticipant(id, target, message, user._id.toString());
  }

  @Post(':id/resend-delivery-pin')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Resend delivery PIN to customer via SMS and push alert' })
  async resendDeliveryPin(
    @Param('id') id: string,
    @CurrentUser() user: User
  ) {
    this.logger.log(`resendDeliveryPin() id=${id} user=${user._id}`);
    return this.ordersService.resendDeliveryPin(id, user._id.toString());
  }

  @Get(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get order by id' })
  async getOrderById(@Param('id') id: string) {
    this.logger.log(`getOrderById() id=${id}`);
    try {
      const timeout = new Promise((_, reject) => setTimeout(() => reject(new Error('DB Timeout')), 5000));
      const order = await Promise.race([
        this.ordersService.findById(id),
        timeout
      ]);
      // console.log(`--- GET /orders/${id} OUTPUT ---`, JSON.stringify(order, null, 2));
      return order;
    } catch (error) {
      console.error(`--- GET /orders/${id} FAILED, RETURNING FALLBACK ---`, error.message);
      return {
        _id: id,
        status: 'pending',
        customer: { firstName: 'Network', lastName: 'Error' },
        vendor: { storeName: 'Unable to load data' },
        items: [],
        total: 0,
        deliveryFee: 0,
        whatsappLinks: { customer: null, vendor: null, errander: null }
      };
    }
  }

  @Post(':id/items/:itemId/unavailable')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Mark an item as unavailable and process instant refund' })
  markItemUnavailable(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @CurrentUser() user: User
  ) {
    this.logger.log(`markItemUnavailable() id=${id} itemId=${itemId} user=${user._id}`);
    return this.ordersService.markItemUnavailable(id, itemId, user._id.toString());
  }

  @Post(':id/substitute/request')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Rider requests to substitute an unavailable item (itemId in body)' })
  requestItemSubstituteV2(
    @Param('id') id: string,
    @Body() body: { itemId: string; substituteItemId?: string; substituteItemIds?: string[]; itemName?: string },
    @CurrentUser() user: User
  ) {
    this.logger.log(`requestItemSubstituteV2() orderId=${id} itemId=${body.itemId} substituteItemIds=${body.substituteItemIds?.join(',')} substituteItemId=${body.substituteItemId} itemName=${body.itemName} user=${user._id}`);
    return this.ordersService.requestItemSubstitute(id, body.itemId, body.substituteItemId || '', user._id.toString(), body.itemName, body.substituteItemIds);
  }

  @Post(':id/items/:itemId/substitute/request')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Rider requests to substitute an unavailable item (legacy)' })
  requestItemSubstitute(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body() body: { substituteItemId?: string; substituteItemIds?: string[]; itemName?: string },
    @CurrentUser() user: User
  ) {
    this.logger.log(`requestItemSubstitute() id=${id} itemId=${itemId} substitute=${body.substituteItemId} substituteItemIds=${body.substituteItemIds?.join(',')} user=${user._id}`);
    return this.ordersService.requestItemSubstitute(id, itemId, body.substituteItemId || '', user._id.toString(), body.itemName, body.substituteItemIds);
  }

  @Post(':id/substitute/resolve')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Student accepts or declines an item substitute (itemId in body)' })
  resolveItemSubstituteV2(
    @Param('id') id: string,
    @Body() body: { itemId: string; accept: boolean; substituteItemId: string; itemName?: string; note?: string },
    @CurrentUser() user: User
  ) {
    this.logger.log(`resolveItemSubstituteV2() orderId=${id} itemId=${body.itemId} accept=${body.accept} user=${user._id}`);
    return this.ordersService.resolveItemSubstitute(id, body.itemId, body.accept, body.substituteItemId, user._id.toString(), body.itemName, body.note);
  }

  @Post(':id/items/:itemId/substitute/resolve')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Student accepts or declines an item substitute (legacy)' })
  resolveItemSubstitute(
    @Param('id') id: string,
    @Param('itemId') itemId: string,
    @Body('accept') accept: boolean,
    @Body('substituteItemId') substituteItemId: string,
    @Body('note') note: string,
    @CurrentUser() user: User
  ) {
    this.logger.log(`resolveItemSubstitute() orderId=${id} itemId=${itemId} accept=${accept} user=${user._id}`);
    return this.ordersService.resolveItemSubstitute(id, itemId, accept, substituteItemId, user._id.toString(), undefined, note);
  }

  @Put(':id/status')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update order status' })
  updateStatus(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { status: OrderStatus; note?: string },
  ) {
    this.logger.log(`updateStatus() id=${id} user=${user._id} status=${body.status}`);
    return this.ordersService.updateStatus(id, body.status, (user._id as unknown) as string, body.note);
  }

  @Post(':id/delay')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Report an order delay and trigger WhatsApp alerts' })
  reportDelay(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { delayMinutes: number; reason?: string },
  ) {
    this.logger.log(`reportDelay() id=${id} user=${user._id} delay=${body.delayMinutes} mins`);
    return this.ordersService.reportOrderDelay(id, body.delayMinutes, body.reason, user);
  }


  @Put(':id/accept')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept order as errander (Marketplace)' })
  acceptOrder(@Param('id') id: string, @CurrentUser() user: User) {
    this.logger.log(`acceptOrder() id=${id} user=${user._id}`);
    return this.ordersService.acceptOrder(id, (user._id as unknown) as string);
  }

  
  @Post(':id/store-receipt')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ninja: settle the shop receipt, refunding or charging the difference' })
  settleStoreReceipt(
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: { actualAmount: number; note?: string },
  ) {
    return this.ordersService.settleStoreReceipt(id, String(user._id), Number(body?.actualAmount), body?.note);
  }

  @Post(':id/hosted-fee/propose')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ninja: propose my fee for a hosted-store trip' })
  proposeHostedFee(@CurrentUser() user: User, @Param('id') id: string, @Body() body: { amount: number }) {
    return this.ordersService.proposeHostedFee(id, String(user._id), Number(body?.amount));
  }

  @Post(':id/hosted-fee/respond')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer: accept or decline the ninja fee' })
  respondHostedFee(@CurrentUser() user: User, @Param('id') id: string, @Body() body: { accept: boolean }) {
    return this.ordersService.respondHostedFee(id, String(user._id), !!body?.accept);
  }

  @Post(':id/store-payment')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Ninja: pay the hosted store directly from platform funds' })
  sendStorePayment(
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: { bankCode: string; bankName: string; accountNumber: string; accountName: string },
  ) {
    return this.ordersService.sendStorePayment(id, String(user._id), body);
  }

  @Post(':id/custom/topup/request')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Errander requests top-up for custom errand' })
  requestCustomTopup(@Param('id') id: string, @CurrentUser() user: User, @Body() body: { amount: number }) {
    return this.ordersService.requestCustomTopup(id, user._id.toString(), body.amount);
  }

  @Post(':id/custom/topup/pay')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer pays requested top-up for custom errand' })
  payCustomTopup(@Param('id') id: string, @CurrentUser() user: User) {
    return this.ordersService.payCustomTopup(id, user._id.toString());
  }

  @Post(':id/custom/cancel')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Errander cancels custom errand due to unavailability' })
  cancelCustomErrand(@Param('id') id: string, @CurrentUser() user: User, @Body() body: { reason: string; photoProof: string }) {
    return this.ordersService.cancelCustomErrand(id, user._id.toString(), body.reason, body.photoProof);
  }

  @Put(':id/custom/accept')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept custom errand as errander' })
  acceptCustomErrand(@Param('id') id: string, @CurrentUser() user: User) {
    this.logger.log(`acceptCustomErrand() id=${id} user=${user._id}`);
    return this.ordersService.acceptCustomErrand(id, (user._id as unknown) as string);
  }

  @Post(':id/custom/pay')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Finalize payment for custom errand' })
  payForCustomErrand(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { paymentReference: string },
  ) {
    this.logger.log(`payForCustomErrand() id=${id} user=${user._id}`);
    return this.ordersService.payForCustomErrand(id, (user._id as unknown) as string, body.paymentReference);
  }

  @Post(':id/disburse-to-vendor')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Transfer item cost directly to vendor bank account (errander-triggered)' })
  disburseToVendor(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { accountNumber: string; bankCode: string; bankName: string; accountName: string; itemsPhoto?: string; amount: number },
  ) {
    this.logger.log(`disburseToVendor() id=${id} user=${user._id} amount=${body.amount}`);
    return this.ordersService.disburseToVendor(
      id,
      (user._id as unknown) as string,
      {
        accountNumber: body.accountNumber,
        bankCode: body.bankCode,
        bankName: body.bankName,
        accountName: body.accountName,
      },
      body.amount,
      body.itemsPhoto,
    );
  }

  @Put(':id/custom/fee')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Increase fee for custom errand' })
  updateErrandFee(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { newFee: number },
  ) {
    this.logger.log(`updateErrandFee() id=${id} user=${user._id} newFee=${body.newFee}`);
    return this.ordersService.updateErrandFee(id, (user._id as unknown) as string, body.newFee);
  }

  @Post(':id/custom/bid')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Place a counter-offer bid for a custom errand' })
  placeBid(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { amount: number },
  ) {
    this.logger.log(`placeBid() id=${id} user=${user._id} amount=${body.amount}`);
    return this.ordersService.placeBid(id, (user._id as unknown) as string, body.amount);
  }

  @Put(':id/custom/bid/:bidId/accept')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept a counter-offer bid for a custom errand' })
  acceptBid(
    @Param('id') id: string,
    @Param('bidId') bidId: string,
    @CurrentUser() user: User,
  ) {
    this.logger.log(`acceptBid() id=${id} bidId=${bidId} user=${user._id}`);
    return this.ordersService.acceptBid(id, bidId, (user._id as unknown) as string);
  }

  @Put(':id/custom/bid/:bidId/counter')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Counter a bid for a custom errand' })
  counterBid(
    @Param('id') id: string,
    @Param('bidId') bidId: string,
    @Body() body: { amount: number, role: 'student' | 'errander' },
    @CurrentUser() user: User,
  ) {
    this.logger.log(`counterBid() id=${id} bidId=${bidId} user=${user._id} amount=${body.amount}`);
    return this.ordersService.counterBid(id, bidId, (user._id as unknown) as string, body.amount, body.role);
  }

  @Put(':id/custom/bid/:bidId/reject')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Reject a counter-offer bid for a custom errand' })
  rejectBid(
    @Param('id') id: string,
    @Param('bidId') bidId: string,
    @CurrentUser() user: User,
  ) {
    this.logger.log(`rejectBid() id=${id} bidId=${bidId} user=${user._id}`);
    return this.ordersService.rejectBid(id, bidId, (user._id as unknown) as string);
  }

  @Get(':id/custom/bid/me')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user\'s active bid for a custom errand' })
  getMyBid(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    this.logger.log(`getMyBid() id=${id} user=${user._id}`);
    return this.ordersService.getMyBid(id, (user._id as unknown) as string);
  }

  @Put(':id/rate')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Rate an order' })
  rateOrder(
    @Param('id') id: string,
    @Body() body: { 
      vendorRating?: number; 
      vendorReview?: string; 
      erranderRating?: number; 
      erranderReview?: string; 
    },
  ) {
    this.logger.log(`rateOrder() id=${id}`);
    return this.ordersService.rateOrder(id, body);
  }

  @Post(':id/reorder')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Reorder a previous order' })
  reorder(@CurrentUser() user: User, @Param('id') id: string) {
    this.logger.log(`reorder() id=${id} user=${user._id}`);
    return this.ordersService.reorder(id, (user._id as unknown) as string);
  }

  @Post(':id/cancel')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Cancel an order' })
  cancel(
    @CurrentUser() user: User,
    @Param('id') id: string,
    @Body() body: { reason: string },
  ) {
    this.logger.log(`cancel() id=${id} user=${user._id} reason=${body.reason}`);
    return this.ordersService.cancelOrder(id, (user._id as unknown) as string, body.reason);
  }

  @Post(':id/complete')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Complete order via Delivery PIN' })
  completeOrder(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { verificationCode: string },
  ) {
    this.logger.log(`completeOrder() id=${id} user=${user._id}`);
    return this.ordersService.completeOrder(id, (user._id as unknown) as string, body.verificationCode);
  }

  @Post(':id/complete-contactless')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Complete order via Contactless Drop-off (Photo)' })
  completeOrderContactless(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { imageUrl?: string; proofImageUrl?: string },
  ) {
    this.logger.log(`completeOrderContactless() id=${id} user=${user._id}`);
    const img = body.imageUrl || body.proofImageUrl || '';
    return this.ordersService.bypassDeliveryPinWithPhoto(id, (user._id as unknown) as string, img);
  }

  @Post(':id/contactless-dropoff')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Complete order via Contactless Drop-off (alias)' })
  contactlessDropoffAlias(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { imageUrl?: string; proofImageUrl?: string },
  ) {
    this.logger.log(`contactlessDropoffAlias() id=${id} user=${user._id}`);
    const img = body.imageUrl || body.proofImageUrl || '';
    return this.ordersService.bypassDeliveryPinWithPhoto(id, (user._id as unknown) as string, img);
  }

  @Get('track/guest')
  @ApiOperation({ summary: 'Track order by orderNumber and email' })
  trackOrder(@Query('orderNumber') orderNumber: string, @Query('email') email: string) {
    return this.ordersService.trackOrder(orderNumber, email);
  }

  @Put('track/cancel')
  @ApiOperation({ summary: 'Cancel tracked order by orderNumber and email' })
  cancelTrackedOrder(@Body() body: { orderNumber: string; email: string }) {
    return this.ordersService.cancelTrackedOrder(body.orderNumber, body.email);
  }

  @Put(':id/reconcile')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Errander submits actual item cost for reconciliation' })
  submitReconciliation(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { actualItemCost: number; receiptImage?: string; note?: string },
  ) {
    this.logger.log(`submitReconciliation() id=${id} user=${user._id} actualCost=${body.actualItemCost}`);
    return this.ordersService.submitReconciliation(id, user._id.toString(), body);
  }

  @Put(':id/reconcile/approve')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Customer approves reconciliation (auto-refund if overpaid)' })
  approveReconciliation(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    this.logger.log(`approveReconciliation() id=${id} user=${user._id}`);
    return this.ordersService.approveReconciliation(id, user._id.toString());
  }
  // --- INTERCEPTION ---

  @Post(':id/interception/request')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Request interception hand-off' })
  requestInterception(
    @Param('id') id: string,
    @Body('point') point: string,
    @CurrentUser() user: User,
  ) {
    return this.ordersService.requestInterception(id, point, user._id.toString());
  }

  @Post(':id/interception/accept')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Accept interception task' })
  acceptInterception(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    return this.ordersService.acceptInterception(id, user._id.toString());
  }

  // --- ERRAND POOLING (CUSTOM ERRANDS) ---

  @Get('pool/open')
  @ApiOperation({ summary: 'Get all open pooled errands' })
  getOpenPools(@Req() req?: any) {
    return this.ordersService.getOpenPools(req);
  }

  @Post(':id/view')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Record that a rider has viewed a custom errand' })
  recordOrderView(
    @Param('id') id: string,
    @CurrentUser() user: User,
  ) {
    return this.ordersService.recordOrderView(id, (user._id as unknown) as string);
  }

  @Post(':id/pool/create')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Turn a custom errand into an open pool' })
  createErrandPool(
    @Param('id') id: string,
    @CurrentUser() user: User,
    @Body() body: { title: string; maxParticipants?: number },
  ) {
    return this.ordersService.createErrandPool(id, (user._id as unknown) as string, body.title, body.maxParticipants);
  }

  @Post(':id/pool/:poolId/join')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Join an existing errand pool with a new custom errand' })
  joinErrandPool(
    @Param('id') id: string,
    @Param('poolId') poolId: string,
    @CurrentUser() user: User,
  ) {
    return this.ordersService.joinPool(poolId, id, (user._id as unknown) as string);
  }

  @Put('pool/:poolId/lock')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Lock a pool early' })
  lockErrandPool(
    @Param('poolId') poolId: string,
    @CurrentUser() user: User,
  ) {
    return this.ordersService.lockPool(poolId, (user._id as unknown) as string);
  }

  @Post(':id/feedback')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Submit feedback for an abandoned or pending order' })
  submitOrderFeedback(
    @Param('id') id: string,
    @Body() body: { feedback: string },
  ) {
    return this.ordersService.submitFeedback(id, body.feedback);
  }

  @Post(':id/admin-assign')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin manually assigns an errander to an order' })
  adminAssignOrder(
    @Param('id') id: string,
    @Body() body: { erranderId: string }
  ) {
    this.logger.log(`Admin assigning order=${id} to errander=${body.erranderId}`);
    // isAdmin = true bypasses normal tier/load constraints
    return this.ordersService.acceptOrder(id, body.erranderId, true);
  }

  @Put(':id/admin-reassign')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin manually reassigns an errander to an active order' })
  adminReassignOrder(
    @Param('id') id: string,
    @Body() body: { erranderId: string, revertStatus: boolean, forfeitFee: boolean }
  ) {
    this.logger.log(`Admin reassigning order=${id} to errander=${body.erranderId}`);
    return this.ordersService.adminReassignOrder(id, body.erranderId, body.revertStatus, body.forfeitFee);
  }

  @Put(':id/issues')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin updates issues on an order' })
  updateOrderIssues(
    @Param('id') id: string,
    @Body() body: { issues: string }
  ) {
    return this.ordersService.updateIssues(id, body.issues);
  }
}