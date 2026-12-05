import { Controller, Get, Param } from '@nestjs/common';
import { ApiOperation, ApiTags } from '@nestjs/swagger';
import { ConsultationsService } from './consultations.service';

/**
 * What a pharmacy sells its time for, readable before signing in.
 *
 * The offer has to be visible while someone is looking at the storefront; asking for a token to see a price is how a booking flow loses the booking.
 */
@ApiTags('Consultations')
@Controller('consultations')
export class ConsultationsPublicController {
  constructor(private readonly service: ConsultationsService) {}

  @Get('public/:vendorId')
  @ApiOperation({ summary: "A pharmacy's active consultation offerings" })
  list(@Param('vendorId') vendorId: string) {
    return this.service.listForVendorPublic(vendorId);
  }
}
