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

  /**
   * Which commit the API is running.
   *
   * The same reason the web app has one: when a fix looks absent, the question is 'is this deployed', and guessed answers have cost hours. Railway exposes the
   * commit as an environment variable, so this is the truth rather than an inference.
   */
  @Get('build')
  build() {
    return {
      commit: (process.env.RAILWAY_GIT_COMMIT_SHA || 'unknown').slice(0, 7),
      at: new Date().toISOString(),
    };
  }

  @Get('fees')
  @ApiOperation({ summary: 'What the platform adds to a consultation price' })
  fees() {
    return this.service.fees();
  }

  @Get('public/:vendorId')
  @ApiOperation({ summary: "A pharmacy's active consultation offerings" })
  list(@Param('vendorId') vendorId: string) {
    return this.service.listForVendorPublic(vendorId);
  }
}
