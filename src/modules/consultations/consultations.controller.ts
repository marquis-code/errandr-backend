import { Body, Controller, Delete, Get, Param, Patch, Post, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/decorators';
import { ConsultationsService } from './consultations.service';

@ApiTags('Consultations')
@Controller('consultations')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class ConsultationsController {
  constructor(private readonly service: ConsultationsService) {}

  @Get('vendor')
  @ApiOperation({ summary: 'My consultation offerings (pharmacy)' })
  mine(@Req() req: any) {
    return this.service.listForVendor(req.user._id.toString());
  }

  @Post('vendor')
  @ApiOperation({ summary: 'Offer a paid consultation (pharmacy)' })
  create(@Req() req: any, @Body() body: any) {
    return this.service.create(req.user._id.toString(), body);
  }

  @Patch('vendor/:id')
  update(@Req() req: any, @Param('id') id: string, @Body() body: any) {
    return this.service.update(req.user._id.toString(), id, body);
  }

  @Delete('vendor/:id')
  remove(@Req() req: any, @Param('id') id: string) {
    return this.service.remove(req.user._id.toString(), id);
  }

  @Get('vendor/:vendorId/list')
  @ApiOperation({ summary: "A pharmacy's consultation offerings" })
  list(@Param('vendorId') vendorId: string) {
    return this.service.listForVendorPublic(vendorId);
  }

  @Post(':id/book')
  @ApiOperation({ summary: 'Pay for and start a consultation' })
  book(@Req() req: any, @Param('id') id: string, @Body() body: { scheduledAt?: string }) {
    return this.service.book(req.user._id.toString(), id, body?.scheduledAt);
  }

  @Get(':conversationId/join')
  @ApiOperation({ summary: 'A signed link into the video room' })
  join(@Req() req: any, @Param('conversationId') conversationId: string) {
    return this.service.joinUrl(req.user._id.toString(), req.user.role, conversationId);
  }

  @Post(':conversationId/start')
  @ApiOperation({ summary: 'Pharmacist opens a call or in-person session' })
  start(@Req() req: any, @Param('conversationId') conversationId: string) {
    return this.service.start(req.user._id.toString(), conversationId);
  }

  @Post(':conversationId/complete')
  @ApiOperation({ summary: 'Pharmacist closes a consultation session' })
  complete(@Req() req: any, @Param('conversationId') conversationId: string) {
    return this.service.complete(req.user._id.toString(), conversationId);
  }

  @Post(':id/card-checkout')
  @ApiOperation({ summary: 'Pay for a consultation by card (Paystack)' })
  cardCheckout(@Req() req: any, @Param('id') id: string, @Body() body: { scheduledAt?: string; callbackBase?: string }) {
    return this.service.startCardPayment(req.user._id.toString(), id, body?.scheduledAt, body?.callbackBase);
  }

  @Post('verify-payment')
  @ApiOperation({ summary: 'Verify a card payment and start the consultation' })
  verifyPayment(@Req() req: any, @Body() body: { reference: string }) {
    return this.service.verifyCardPayment(req.user._id.toString(), String(body?.reference || ''));
  }

  @Post(':conversationId/check-in')
  @ApiOperation({ summary: 'Student checks in at the pharmacy with their code' })
  checkIn(@Req() req: any, @Param('conversationId') conversationId: string, @Body() body: { code: string }) {
    return this.service.checkIn(req.user._id.toString(), conversationId, body?.code);
  }
}
