import {
  Controller, Get, Post, Put, Patch, Body, Param, Query, Req,
  UseGuards, Logger, DefaultValuePipe, ParseIntPipe, BadRequestException, NotFoundException
} from '@nestjs/common';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { VendorsService } from './vendors.service';
import { JwtAuthGuard, CurrentUser, Roles, RolesGuard, OptionalJwtAuthGuard } from '../../common/decorators';
import { User, UserRole } from '../users/schemas/user.schema';
import { VendorCategory } from './schemas/vendor.schema';

@ApiTags('Vendors')
@Controller('vendors')
export class VendorsController {
  constructor(private readonly vendorsService: VendorsService) {}

  @Post(':id/notify')
  @ApiOperation({ summary: 'Request notification when a vendor comes online' })
  notifyWhenOnline(@Param('id') vendorId: string, @Body() body: { email: string, pushSubscription?: any }) {
    if (!body.email) {
      throw new BadRequestException('Email is required');
    }
    return this.vendorsService.addNotificationRequest(vendorId, body.email, body.pushSubscription);
  }

  @Post('hosted-stores')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Create a hosted store with its catalogue' })
  createHostedStore(@CurrentUser() user: User, @Body() body: any) {
    return this.vendorsService.createHostedStore(String(user._id), body);
  }

  @Put('hosted-stores/:id')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  updateHostedStore(@Param('id') id: string, @Body() body: any) {
    return this.vendorsService.updateHostedStore(id, body);
  }

  @Get('hosted-stores/:id/items')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  hostedStoreItems(@Param('id') id: string) {
    return this.vendorsService.hostedStoreItems(id);
  }

  @Put('hosted-stores/:id/items')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  updateHostedStoreItems(@Param('id') id: string, @Body() body: { items: any[] }) {
    return this.vendorsService.updateHostedStoreItems(id, body?.items || []);
  }

  @Get('hosted-stores-public')
  @ApiOperation({ summary: 'Public: does this API see any hosted store?' })
  async hostedStoresPublic() {
    let error: string | null = null;
    const stores = await this.vendorsService.listHostedStores().catch((e: any) => {
      error = String(e?.message || e);
      return [] as any[];
    });
    const real = (stores || []).filter((v: any) => !v?.diagnostic);
    return {
      total: real.length,
      names: real.map((v: any) => v.storeName),
      diagnostic: (stores || []).find((v: any) => v?.diagnostic) || null,
      error,
    };
  }

  @Get('hosted-stores')
  @UseGuards(JwtAuthGuard, RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'List hosted stores' })
  async listHostedStores() {
    // A listing failure must not take the admin page down; an empty list is recoverable, a 500 is not.
    try {
      return await this.vendorsService.listHostedStores();
    } catch (error) {
      console.error('Hosted stores listing failed:', (error as any)?.message || error);
      return [];
    }
  }

  @Post()
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Register as vendor' })
  create(@CurrentUser() user: User, @Body() body: any) {
    return this.vendorsService.create((user._id as unknown) as string, body);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get()
  @ApiOperation({ summary: 'List all approved vendors' })
  findAll(
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number = 1,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit: number = 20,
    @Query('category') category?: VendorCategory,
    @Query('isInsideCampus') isInsideCampus?: boolean,
    @Query('isStudentBusiness') isStudentBusiness?: boolean,
    @Query('preOrderOnly') preOrderOnly?: boolean,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Req() req?: any,
  ) {
    return this.vendorsService.findAll({
      category,
      isInsideCampus,
      isStudentBusiness,
      preOrderOnly,
      search,
      sortBy,
      page,
      limit,
    }, req);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('student-businesses')
  @ApiOperation({ summary: 'Get all student-owned businesses' })
  getStudentBusinesses(@Req() req?: any) {
    return this.vendorsService.getStudentBusinesses(req);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('categories')
  @ApiOperation({ summary: 'Get vendor categories' })
  getCategories(@Req() req?: any) {
    return this.vendorsService.getCategories(req);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('online')
  @ApiOperation({ summary: 'Get online vendors' })
  getOnlineVendors(@Req() req?: any) {
    return this.vendorsService.getOnlineVendors(req);
  }

  @Get('check-subdomain/:subdomain')
  @ApiOperation({ summary: 'Check if a subdomain is available' })
  checkSubdomain(@Param('subdomain') subdomain: string) {
    return this.vendorsService.checkSubdomainAvailability(subdomain);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('subdomain/:subdomain')
  @ApiOperation({ summary: 'Get vendor by subdomain' })
  findBySubdomain(@Param('subdomain') subdomain: string, @Req() req?: any) {
    return this.vendorsService.findBySubdomain(subdomain, req);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get('popular')
  @ApiOperation({ summary: 'Get popular vendors' })
  getPopularVendors(@Req() req?: any) {
    return this.vendorsService.getPopularVendors(req);
  }

  @Get('nearby')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get nearby vendors' })
  getNearbyVendors(
    @Query('lng') lng: number,
    @Query('lat') lat: number,
    @Query('maxDistance') maxDistance?: number,
    @Req() req?: any,
  ) {
    return this.vendorsService.getNearbyVendors(lng, lat, maxDistance, req);
  }

  @Get('mine')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user vendor profile' })
  async getMyVendor(@CurrentUser() user: User) {
    try {
      return await this.vendorsService.findByOwner((user._id as unknown) as string);
    } catch (e: any) {
      if (e.status === 404 || e.response?.statusCode === 404) return null;
      throw e;
    }
  }

  @Get('mine/stats')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Get current user vendor statistics' })
  async getMyVendorStats(@CurrentUser() user: User) {
    try {
      return await this.vendorsService.getVendorStats((user._id as unknown) as string);
    } catch (e: any) {
      if (e.status === 404 || e.response?.statusCode === 404) {
        return { totalSales: 0, todaySales: 0, totalOrders: 0, todayOrders: 0, activeOrders: 0, rating: 5.0, reviewsCount: 0 };
      }
      throw e;
    }
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Post('batch')
  @ApiOperation({ summary: 'Get multiple vendors by IDs' })
  findByIds(@Body() body: { ids: string[] }, @Req() req?: any) {
    if (!body.ids || !Array.isArray(body.ids)) {
      throw new BadRequestException('ids must be an array of strings');
    }
    return this.vendorsService.findByIds(body.ids, req);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id')
  @ApiOperation({ summary: 'Get vendor by ID' })
  findById(@Param('id') id: string, @Req() req?: any) {
    return this.vendorsService.findById(id, req);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id/status')
  @ApiOperation({ summary: 'Get vendor real-time status' })
  getStatus(@Param('id') id: string, @Req() req?: any) {
    return this.vendorsService.getVendorStatus(id, req);
  }

  /**
   * Update the signed-in vendor's own store.
   *
   * Declared BEFORE @Put(':id') on purpose: without it, PUT /vendors/profile matched the :id route
   * with id = "profile", findById threw a CastError, and the client saw a 500 with no explanation.
   */
  @Put('profile')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update the current vendor\'s own profile' })
  async updateMyProfile(@CurrentUser() user: User, @Body() body: any) {
    const mine = await this.vendorsService.findByOwner((user._id as unknown) as string);
    const id = (mine as any)?._id?.toString() || (mine as any)?.id;
    if (!id) throw new NotFoundException('No store is linked to this account');
    return this.vendorsService.update(id, (user._id as unknown) as string, body);
  }

  @Put(':id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update vendor profile' })
  update(@Param('id') id: string, @CurrentUser() user: User, @Body() body: any) {
    return this.vendorsService.update(id, (user._id as unknown) as string, body);
  }

  @Patch('admin/update/:id')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Admin update vendor (e.g. prepaid promo settings)' })
  adminUpdate(@Param('id') id: string, @CurrentUser() user: User, @Body() body: any) {
    if (user.role !== 'admin') throw new BadRequestException('Unauthorized');
    return this.vendorsService.adminUpdate(id, body);
  }

  @Patch('fcm-token')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Update vendor FCM token' })
  updateFcmToken(@CurrentUser() user: User, @Body('fcmToken') fcmToken: string) {
    return this.vendorsService.updateFcmToken((user._id as unknown) as string, fcmToken);
  }

  @Put(':id/toggle-online')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Toggle vendor online/offline status' })
  toggleOnline(@Param('id') id: string, @CurrentUser() user: User) {
    return this.vendorsService.toggleOnline(id, user);
  }

  // The campus resolver reads req.user BEFORE the X-Institution-Id header, so a
  // route that accepts a token MUST populate req.user or a pinned user could be
  // scoped to another campus just by sending that campus's header.
  @UseGuards(OptionalJwtAuthGuard)
  @Get(':id/reviews')
  @ApiOperation({ summary: 'Get reviews for a vendor' })
  getReviews(
    @Param('id') id: string,
    @Query('page', new DefaultValuePipe(1), ParseIntPipe) page: number,
    @Query('limit', new DefaultValuePipe(10), ParseIntPipe) limit: number,
    @Req() req?: any,
  ) {
    return this.vendorsService.getVendorReviews(id, page, limit, req);
  }
}
