import { Body, Controller, Get, Param, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/decorators';
import { PharmacyChatService } from './pharmacy-chat.service';

@ApiTags('Pharmacy Chat')
@Controller('pharmacy-chat')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class PharmacyChatController {
  constructor(private readonly service: PharmacyChatService) {}

  @Post()
  @ApiOperation({ summary: 'Ask a pharmacist about a medicine' })
  start(
    @Req() req: any,
    @Body() body: { vendorId: string; productId?: string; orderId?: string; message: string; attachments?: any[] },
  ) {
    return this.service.start(req.user._id.toString(), body);
  }

  @Get('mine')
  @ApiOperation({ summary: 'My questions to pharmacies, with unread counts' })
  mine(@Req() req: any) {
    return this.service.listForCustomerWithUnread(req.user._id.toString());
  }

  @Get(':id/contact')
  @ApiOperation({ summary: "A pharmacy's phone, for a customer in this thread" })
  contact(@Req() req: any, @Param('id') id: string) {
    return this.service.contactFor(req.user._id.toString(), id);
  }

  @Post(':id/ping')
  @ApiOperation({ summary: 'Nudge a pharmacy that has stopped answering' })
  ping(@Req() req: any, @Param('id') id: string) {
    return this.service.ping(req.user._id.toString(), id);
  }

  @Post(':id/read')
  @ApiOperation({ summary: 'Mark a pharmacy conversation read' })
  markRead(@Req() req: any, @Param('id') id: string) {
    return this.service.markRead(req.user._id.toString(), req.user.role, id);
  }

  @Get('vendor')
  @ApiOperation({ summary: 'Questions sent to my store' })
  forVendor(@Req() req: any, @Query('status') status?: string) {
    return this.service.listForVendor(req.user._id.toString(), status);
  }

  @Get('vendor/review-queue')
  @ApiOperation({ summary: 'What a pharmacist must clear before dispatch' })
  reviewQueue(@Req() req: any) {
    return this.service.reviewQueue(req.user._id.toString());
  }

  @Get('vendor/prescriptions')
  @ApiOperation({ summary: 'Prescription orders waiting for a pharmacist' })
  pendingPrescriptions(@Req() req: any) {
    return this.service.pendingPrescriptions(req.user._id.toString());
  }

  @Post('vendor/prescriptions/:orderId')
  @ApiOperation({ summary: 'Approve or reject a prescription' })
  reviewPrescription(
    @Req() req: any,
    @Param('orderId') orderId: string,
    @Body() body: { decision: 'approved' | 'rejected'; note?: string },
  ) {
    return this.service.reviewPrescription(req.user._id.toString(), orderId, body.decision, body.note || '');
  }

  @Post(':id/close')
  @ApiOperation({ summary: 'Close a conversation (pharmacist, or the customer)' })
  close(@Req() req: any, @Param('id') id: string, @Body() body: { note?: string }) {
    return this.service.close(req.user._id.toString(), req.user.role, id, body?.note);
  }

  @Post('vendor/prescriptions/:orderId/proof')
  @ApiOperation({ summary: 'Attach a photo of the sealed pack to an order' })
  submitProof(@Req() req: any, @Param('orderId') orderId: string, @Body() body: { image: string }) {
    return this.service.submitDispenseProof(req.user._id.toString(), orderId, body?.image);
  }

  @Post(':id/messages')
  @ApiOperation({ summary: 'Reply in a pharmacy conversation' })
  reply(@Req() req: any, @Param('id') id: string, @Body() body: { message: string; attachments?: any[] }) {
    return this.service.reply(req.user._id.toString(), req.user.role, id, body.message, body.attachments);
  }
}
