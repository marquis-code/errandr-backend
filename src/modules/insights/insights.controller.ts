import { Body, Controller, Get, Post, Query, Req, UseGuards } from '@nestjs/common';
import { ApiBearerAuth, ApiOperation, ApiTags } from '@nestjs/swagger';
import { JwtAuthGuard } from '../../common/decorators';
import { InsightsService } from './insights.service';

@ApiTags('Insights')
@Controller('insights')
export class InsightsController {
  constructor(private readonly service: InsightsService) {}

  /** Public: the app reports what a search returned so the pharmacy side can see what is missing. */
  @Post('search-log')
  @ApiOperation({ summary: 'Record a search and how many results it found' })
  logSearch(@Body() body: { term: string; results: number; campus?: string }) {
    return this.service.logSearch(body?.term, body?.results, body?.campus);
  }

  @Get('vendor')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Revenue, speed, stock and demand for my store' })
  vendor(@Req() req: any, @Query('days') days?: string) {
    return this.service.vendorAnalytics(req.user._id.toString(), Number(days) || 30);
  }
}
