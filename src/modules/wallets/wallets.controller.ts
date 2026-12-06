import { Controller, Get, Post, Put, Body, UseGuards, Param, Res, StreamableFile, Query, Req } from '@nestjs/common';
import { Response } from 'express';
import { ApiTags, ApiBearerAuth, ApiOperation } from '@nestjs/swagger';
import { WalletsService } from './wallets.service';
import { JwtAuthGuard, CurrentUser, Roles, RolesGuard, PermissionsGuard, RequirePermissions } from '../../common/decorators';
import { User, UserRole } from '../users/schemas/user.schema';
import { UpdatePreferencesDto } from './dto/update-preferences.dto';
import { FundWalletDto } from './dto/fund-wallet.dto';

@ApiTags('Wallets')
@Controller('wallets')
@UseGuards(JwtAuthGuard)
@ApiBearerAuth()
export class WalletsController {
  constructor(private readonly walletsService: WalletsService) {}

  @Get('mine')
  @ApiOperation({ summary: 'Get my wallet balance and details' })
  getWallet(@CurrentUser() user: User) {
    return this.walletsService.getOrCreateWallet((user._id as unknown) as string);
  }

  @Get('transactions')
  @ApiOperation({ summary: 'Get my transaction history' })
  getTransactions(@CurrentUser() user: User) {
    return this.walletsService.getTransactions((user._id as unknown) as string);
  }

  @Post('subscribe-prime')
  @ApiOperation({ summary: 'Subscribe to Campus Prime via Wallet Deduction' })
  async subscribePrime(@CurrentUser() user: User) {
    await this.walletsService.subscribeToPrime((user._id as unknown) as string);
    return { success: true, message: 'Campus Prime subscription successful.' };
  }

  @Put('preferences')
  @ApiOperation({ summary: 'Update payout preferences and bank details' })
  updatePreferences(
    @CurrentUser() user: User,
    @Body() body: UpdatePreferencesDto,
  ) {
    return this.walletsService.updatePreferences((user._id as unknown) as string, body.preference, body.bankDetails, body.metadata, body.bankAccounts);
  }

  @Put('payout-account')
  @ApiOperation({ summary: 'Save the bank account payouts are sent to' })
  async savePayoutAccount(
    @CurrentUser() user: User,
    @Body() body: { accountNumber: string; bankCode: string; bankName?: string; accountName?: string },
  ) {
    return this.walletsService.savePayoutAccount((user._id as unknown) as string, body);
  }

  @Get('payout-account')
  @ApiOperation({ summary: 'The saved payout account, and whether it is usable' })
  async getPayoutAccount(@CurrentUser() user: User) {
    return this.walletsService.getPayoutAccount((user._id as unknown) as string);
  }

  @Post('withdraw')
  @ApiOperation({ summary: 'Request a withdrawal via Paystack' })
  async requestWithdrawal(
    @CurrentUser() user: User,
    @Body() body: { amount: number; bankAccount?: { accountNumber: string, bankCode: string }; isInstant?: boolean },
  ) {
    await this.walletsService.withdrawFunds(
      (user._id as unknown) as string,
      body.amount,
      user.email,
      `${user.firstName} ${user.lastName}`,
      body.bankAccount,
      body.isInstant
    );
    return { success: true, message: 'Withdrawal initiated via Paystack' };
  }

  @Get('all')
  // @UseGuards(RolesGuard) // Assuming RolesGuard is correctly set up
  @ApiOperation({ summary: 'Get all transactions (admin)' })
  async getAllTransactions(
    @Query('page') page: string = '1',
    @Query('limit') limit: string = '50',
    @Query('startDate') startDate?: string,
    @Query('endDate') endDate?: string,
    @Query('status') status?: string,
    @Query('search') search?: string,
    @Query('sortBy') sortBy?: string,
    @Query('sortOrder') sortOrder?: string,
    @Query('exportAsCsv') exportAsCsv?: string,
    @Query('type') type?: string,
    @Query('category') category?: string,
    @Query('userRole') userRole?: string,
    @Query('userId') userId?: string,
    @Res({ passthrough: true }) res?: Response
  ) {
    const isExport = exportAsCsv === 'true';
    const result = await this.walletsService.getAllTransactions(
      Number(page),
      Number(limit),
      startDate,
      endDate,
      status,
      search,
      sortBy,
      sortOrder,
      isExport,
      type,
      category,
      userRole,
      userId
    );

    if (isExport && res) {
      res.set({
        'Content-Type': 'text/csv',
        'Content-Disposition': 'attachment; filename="transactions.csv"',
      });
      return new StreamableFile(Buffer.from(result as string));
    }
    return result;
  }

  @Get('global-stats')
  @ApiOperation({ summary: 'Get global wallet stats (admin)' })
  getGlobalStats() {
    return this.walletsService.getGlobalStats();
  }

  @Get('withdrawal-quote')
  @UseGuards(JwtAuthGuard)
  @ApiBearerAuth()
  @ApiOperation({ summary: 'Fee and net amount for a withdrawal before requesting it' })
  async withdrawalQuote(@Req() req: any, @Query('amount') amount?: string, @Query('instant') instant?: string) {
    const wallet = await this.walletsService.getOrCreateWallet(String(req.user?._id));
    return this.walletsService.withdrawalQuote(Number(amount) || 0, instant === 'true', (wallet as any)?.payoutPreference);
  }

  @Put('transactions/:id/approve')
  @ApiOperation({ summary: 'Approve a payout request (admin)' })
  async approvePayoutRequest(@Param('id') id: string, @Body() body: { pin?: string }) {
    await this.walletsService.approvePayoutRequest(id, body?.pin);
    return { success: true, message: 'Payout approved and processing via Paystack' };
  }

  @Put('transactions/:id/reject')
  @ApiOperation({ summary: 'Reject a payout request (admin)' })
  async rejectPayoutRequest(@Param('id') id: string) {
    await this.walletsService.rejectPayoutRequest(id);
    return { success: true, message: 'Payout rejected and refunded' };
  }

  @Put('transactions/:id/mark-paid')
  @ApiOperation({ summary: 'Mark a payout request as paid manually (admin)' })
  async markPayoutAsPaid(@Param('id') id: string) {
    await this.walletsService.markPayoutAsPaid(id);
    return { success: true, message: 'Payout marked as completed manually' };
  }

  @Get('transactions/:id/receipt')
  @ApiOperation({ summary: 'Download transaction receipt' })
  async downloadReceipt(@Param('id') id: string, @Res({ passthrough: true }) res: Response) {
    const buffer = await this.walletsService.generateReceipt(id);
    res.set({
      'Content-Type': 'application/pdf',
      'Content-Disposition': `attachment; filename="receipt-${id}.pdf"`,
    });
    return new StreamableFile(buffer);
  }

  @Post('admin/fund/:userId')
  @UseGuards(RolesGuard, PermissionsGuard)
  @Roles(UserRole.ADMIN)
  @RequirePermissions('can_credit_vendor_wallet', 'can_credit_wallet', 'can_credit_user_wallet', 'can_credit_dispatcher_wallet')
  @ApiOperation({ summary: 'Manually fund a user wallet (Admin)' })
  async fundWalletByAdmin(
    @Param('userId') userId: string,
    @Body() body: FundWalletDto
  ) {
    await this.walletsService.fundWalletByAdmin(userId, body.amount, body.description);
    return { success: true, message: 'Wallet funded successfully' };
  }

  @Post('admin/debit/:userId')
  @UseGuards(RolesGuard, PermissionsGuard)
  @Roles(UserRole.ADMIN)
  @RequirePermissions('can_debit_vendor_wallet', 'can_debit_wallet', 'can_debit_user_wallet', 'can_debit_dispatcher_wallet')
  @ApiOperation({ summary: 'Manually debit a user wallet (Admin)' })
  async debitWalletByAdmin(
    @Param('userId') userId: string,
    @Body() body: any,
    @Req() req: any
  ) {
    await this.walletsService.debitWallet(
      userId, 
      body.amount, 
      body.description || 'Manual Payout Adjustment',
      'manual',
      req.user?._id?.toString() || req.user?.id,
      body.proofOfTransaction
    );
    return { success: true, message: 'Wallet debited successfully' };
  }

  @Put('admin/preferences/:userId')
  @UseGuards(RolesGuard)
  @Roles(UserRole.ADMIN)
  @ApiOperation({ summary: 'Update payout preferences and bank details for a user (Admin)' })
  updatePreferencesByAdmin(
    @Param('userId') userId: string,
    @Body() body: UpdatePreferencesDto,
  ) {
    return this.walletsService.updatePreferences(userId, body.preference, body.bankDetails, body.metadata, body.bankAccounts);
  }
}
