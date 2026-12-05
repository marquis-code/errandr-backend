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
  book(@Req() req: any, @Param('id') id: string) {
    return this.service.book(req.user._id.toString(), id);
  }
}
