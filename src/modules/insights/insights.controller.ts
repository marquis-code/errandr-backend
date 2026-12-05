import { Body, Controller, Get, Post, Put, Query, Req, UseGuards } from '@nestjs/common';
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
  @ApiOperation({ summary: 'Revenue, speed, stock, ratings and demand for my store' })
  vendor(@Req() req: any, @Query('days') days?: string) {
    return this.service.vendorAnalytics(req.user._id.toString(), Number(days) || 30);
  }

  @Get('vendor/stock-history')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Every stock movement on my shelf' })
  stockHistory(@Req() req: any, @Query('days') days?: string, @Query('productId') productId?: string) {
    return this.service.stockHistory(req.user._id.toString(), Number(days) || 30, productId);
  }

  @Get('vendor/reorder')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'What to buy next, based on sales velocity' })
  reorder(@Req() req: any) {
    return this.service.reorderSuggestions(req.user._id.toString());
  }

  @Put('vendor/lead-time')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'How many days a supplier takes to deliver' })
  setLeadTime(@Req() req: any, @Body() body: { days: number }) {
    return this.service.setLeadTime(req.user._id.toString(), Number(body?.days));
  }
}
