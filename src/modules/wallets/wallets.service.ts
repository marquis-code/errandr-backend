import { BadRequestException, Injectable, NotFoundException, Inject, forwardRef, Logger, BadGatewayException } from '@nestjs/common';
import type { OnModuleInit } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Wallet, WalletDocument, PayoutPreference } from './schemas/wallet.schema';
import { Transaction, TransactionDocument, TransactionType, TransactionStatus } from './schemas/transaction.schema';
import { PaystackService } from '../payments/paystack.service';
import { NotificationsService } from '../notifications/notifications.service';
import { EmailService } from '../email/email.service';
import { User } from '../users/schemas/user.schema';
import { Order } from '../orders/schemas/order.schema';
import { Vendor } from '../vendors/schemas/vendor.schema';
import { SystemSetting } from '../admin/schemas/system-setting.schema';
import { v4 as uuidv4 } from 'uuid';

/** Goes to the operator's own number, not the customer's. */
const WITHDRAWAL_ALERT_PHONE = process.env.WITHDRAWAL_ALERT_PHONE || '+2348147626503';

@Injectable()
export class WalletsService implements OnModuleInit {
  private readonly logger = new Logger(WalletsService.name);

  constructor(
    @InjectModel(Wallet.name) private walletModel: Model<WalletDocument>,
    @InjectModel(Transaction.name) private transactionModel: Model<TransactionDocument>,
    @InjectModel(User.name) private userModel: Model<User>,
    @InjectModel(Order.name) private orderModel: Model<Order>,
    @InjectModel(Vendor.name) private vendorModel: Model<any>,
    @InjectModel(SystemSetting.name) private systemSettingModel: Model<SystemSetting>,
    @Inject(forwardRef(() => PaystackService)) private paystackService: PaystackService,
    private emailService: EmailService,
    @Inject(forwardRef(() => NotificationsService)) private notificationsService: NotificationsService,
  ) {}

  /**
   * Prepare the reference index on boot.
   *
   * A unique index cannot be created over existing duplicates, and this database has been writing transactions for months. Rather than fail to start, the service
   * removes the duplicates first: the earliest row keeps the reference, later ones lose it (they are the double-credits this index exists to prevent), and empty
   * strings are cleared because they are not references at all.
   *
   * Idempotent: on a clean database it finds nothing to do and just ensures the index exists.
   */
  async onModuleInit(): Promise<void> {
    try {
      const collection = this.transactionModel.collection;

      // Clear empty-string references: dozens of them would collide with each other for no reason.
      await collection.updateMany({ reference: '' }, { $unset: { reference: '' } }).catch(() => undefined);

      const duplicates = await collection
        .aggregate([
          { $match: { reference: { $exists: true, $type: 'string', $ne: null } } },
          { $sort: { createdAt: 1, _id: 1 } },
          { $group: { _id: '$reference', ids: { $push: '$_id' }, count: { $sum: 1 } } },
          { $match: { count: { $gt: 1 } } },
        ])
        .toArray();

      for (const duplicate of duplicates as any[]) {
        const [, ...later] = duplicate.ids;
        if (later.length) {
          await collection
            .updateMany({ _id: { $in: later } }, { $unset: { reference: '' } })
            .catch(() => undefined);
        }
      }

      if (duplicates.length) {
        this.logger?.warn?.(`Cleared duplicate transaction references on ${duplicates.length} value(s) before building the unique index`);
      }

      // A pre-existing non-unique index on the same key would block the unique one.
      const indexes = await collection.indexes().catch(() => [] as any[]);
      for (const index of indexes as any[]) {
        const isReferenceIndex = index?.key && Object.keys(index.key).length === 1 && index.key.reference === 1;
        if (isReferenceIndex && !index.unique) {
          await collection.dropIndex(index.name).catch(() => undefined);
        }
      }

      /*
       * Failed payouts were debited and then refunded to the balance, but the refund was never recorded as a transaction. The ledger therefore read lower than the
       * wallet by exactly those amounts (₦78,300 for one pharmacy), which makes every later reconciliation cry wolf. Each missing reversal is written once,
       * keyed by the failed transaction's id so a restart cannot duplicate it.
       */
      const failedPayouts = await collection
        .find({ type: 'debit', description: { $regex: 'Payout failed', $options: 'i' } })
        .limit(200)
        .toArray()
        .catch(() => [] as any[]);

      for (const failed of failedPayouts as any[]) {
        const reference = `payout_reversal_${String(failed._id)}`;
        const exists = await collection.findOne({ reference }).catch(() => null);
        if (exists) continue;

        await collection
          .insertOne({
            wallet: failed.wallet,
            amount: failed.amount,
            type: 'credit',
            description: `Reversal — payout failed: ${String(failed.description || '').replace(/^Payout failed:\s*/i, '').slice(0, 120)}`,
            reference,
            status: 'completed',
            actionType: 'refund',
            createdAt: new Date(),
            updatedAt: new Date(),
          })
          .catch(() => undefined);
      }

      await collection.createIndex(
        { reference: 1 },
        { unique: true, partialFilterExpression: { reference: { $exists: true, $type: 'string' } } },
      ).catch((error: any) => {
        this.logger?.warn?.(`Could not ensure the reference index: ${error?.message || error}`);
      });
    } catch (error: any) {
      this.logger?.warn?.(`Reference index preparation skipped: ${error?.message || error}`);
    }
  }

  async getOrCreateWallet(userId: string): Promise<WalletDocument> {
    let wallet = await this.walletModel.findOne({ owner: userId });
    if (!wallet) {
      try {
        wallet = await this.walletModel.create({ owner: userId });
      } catch (error: any) {
        if (error.code === 11000) {
          wallet = await this.walletModel.findOne({ owner: userId });
        } else {
          throw error;
        }
      }
    }
    if (wallet && !wallet.virtualAccount) {
      // Check for cooldown to avoid spamming the paystack api if it fails
      const lastErrorAt = wallet.metadata?.virtualAccountLastErrorAt;
      const cooldownHours = 24;
      const shouldAttempt = !lastErrorAt || (new Date().getTime() - new Date(lastErrorAt).getTime()) > cooldownHours * 60 * 60 * 1000;
      
      if (shouldAttempt) {
        // Async fire-and-forget to avoid blocking the initial wallet load
        this.generateVirtualAccount(wallet).catch(err => {
          console.error('Failed to generate virtual account for wallet:', err.message);
        });
      }
    }

    return wallet as WalletDocument;
  }

  async generateVirtualAccount(wallet: WalletDocument): Promise<void> {
    if (wallet.virtualAccount) return; // Already exists

    const user = await this.userModel.findById(wallet.owner);
    if (!user) return;

    try {
      let customerId = wallet.paystackCustomerId;
      
      if (!customerId) {
        // 1. Create Customer
        const customer = await this.paystackService.createCustomer({
          email: user.email || `${user._id}@erranders.org`,
          first_name: user.firstName || 'Errander',
          last_name: user.lastName || 'User',
          phone: user.phone || '00000000000'
        });
        customerId = customer.customer_code;
        wallet.paystackCustomerId = customerId;
        await wallet.save();
      }

      // 2. Create Dedicated Virtual Account
      const dva = await this.paystackService.createDedicatedAccount({
        customer: customerId as string,
        preferred_bank: 'wema-bank'
      });

      // 3. Save to wallet
      wallet.virtualAccount = {
        bankName: dva.bank.name,
        accountNumber: dva.account_number,
        accountName: dva.account_name
      };
      await wallet.save();
    } catch (error: any) {
      console.error(`Error generating virtual account for ${user._id}:`, error.message);
      wallet.metadata = wallet.metadata || {};
      wallet.metadata.virtualAccountLastErrorAt = new Date().toISOString();
      await wallet.save();
      throw error;
    }
  }

  async getWallet(userId: string): Promise<WalletDocument> {
    const wallet = await this.walletModel.findOne({ owner: userId });
    if (!wallet) throw new NotFoundException('Wallet not found');
    return wallet;
  }

  async subscribeToPrime(userId: string): Promise<void> {
    const fee = 1500;
    await this.debitWallet(userId, fee, 'Campus Prime Subscription - 30 Days');
    
    const expiry = new Date();
    expiry.setDate(expiry.getDate() + 30);
    await this.userModel.findByIdAndUpdate(userId, {
      campusPrimeActive: true,
      campusPrimeExpiry: expiry,
    });
  }

  async getTransactions(userId: string): Promise<TransactionDocument[]> {
    const wallet = await this.getOrCreateWallet(userId);
    return this.transactionModel
      .find({ wallet: wallet._id })
      .sort({ createdAt: -1 })
      .limit(50);
  }

  /**
   * Adds to the customer's unpaid buffer pot.
   *
   * Separate from creditWallet on purpose: this money is not spendable in the app. It is owed to
   * the customer's bank account and leaves on the nightly buffer payout.
   */
  async creditBuffer(userId: string, amount: number, description: string): Promise<void> {
    if (!amount || amount <= 0) return;
    await this.walletModel.updateOne(
      { owner: userId },
      { $inc: { bufferBalance: amount }, $set: { updatedAt: new Date() } },
      { upsert: true },
    );
    this.logger?.log?.(`Buffer ₦${amount} credited to ${userId}: ${description}`);
  }

  async creditWallet(
    userId: string,
    amount: number,
    description: string,
    orderId?: string,
    reference?: string,
    actionType: string = 'automatic',
    actionBy?: string,
    proofOfTransaction?: string,
  ): Promise<void> {
    // 1. Idempotency Check: Don't process the same reference twice
    if (reference) {
      const existing = await this.transactionModel.findOne({ reference });
      if (existing) return; 
    }

    const wallet = await this.getOrCreateWallet(userId);
    
    // Check if we already processed this order payout to prevent double-crediting
    if (orderId) {
      const existing = await this.transactionModel.findOne({
        wallet: wallet._id,
        order: orderId,
        type: TransactionType.CREDIT,
      });
      if (existing) {
        return; 
      }
    }
    
    // Atomic increment, then the record, with the same reversal guarantee as a debit.
    const credited = await this.walletModel.findOneAndUpdate(
      { _id: wallet._id },
      { $inc: { balance: amount, totalEarned: amount } },
      { new: true },
    );
    if (!credited) throw new NotFoundException('Wallet not found');

    let userSynced = false;
    try {
      await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: amount } });
      userSynced = true;

      await this.transactionModel.create({
        wallet: wallet._id,
        amount,
        type: TransactionType.CREDIT,
        description,
        order: orderId,
        reference,
        status: TransactionStatus.COMPLETED,
        actionType,
        actionBy,
        proofOfTransaction,
      });
    } catch (error: any) {
      // 11000: the unique reference index refused a second credit for the same payment. That is the desired outcome.
      if (error?.code === 11000) {
        await this.walletModel
          .updateOne({ _id: wallet._id }, { $inc: { balance: -amount, totalEarned: -amount } })
          .catch(() => undefined);
        if (userSynced) {
          await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: -amount } }).catch(() => undefined);
        }
        this.logger?.log?.(`Duplicate reference ${reference} ignored: already credited`);
        return;
      }
      await this.walletModel
        .updateOne({ _id: wallet._id }, { $inc: { balance: -amount, totalEarned: -amount } })
        .catch(() => undefined);
      if (userSynced) {
        await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: -amount } }).catch(() => undefined);
      }
      this.logger?.error?.(`Credit reversed for ${userId} after ledger failure: ${(error as any)?.message || error}`);
      throw error;
    }

    // Send Top-up Email if this is a top-up
    const lowerDesc = description.toLowerCase();
    if (lowerDesc.includes('top-up') || lowerDesc.includes('funded') || lowerDesc.includes('virtual account transfer') || lowerDesc.includes('deposit')) {
      try {
        const user = await this.userModel.findById(userId);
        if (user && user.email) {
          await this.emailService.sendWalletFundingSuccess(user.email, amount, description);
        }
      } catch (e) {
        console.error('Failed to send wallet credit email:', e.message);
      }
    }
  }

  async debitWallet(
    userId: string,
    amount: number,
    description: string,
    actionType: string = 'automatic',
    actionBy?: string,
    proofOfTransaction?: string,
  ): Promise<void> {
    /*
     * One atomic decrement, then the record.
     *
     * The balance check and the subtraction were two steps, so two concurrent requests could both pass the check and both subtract. findOneAndUpdate with a
     * `balance >= amount` filter makes the check and the write the same operation: the second request finds no matching document and is refused.
     *
     * If the transaction row then fails, the decrement is reversed. Money never moves without a record, and the balance is never left short because a log
     * write failed.
     */
    const wallet = await this.getOrCreateWallet(userId);
    const debited = await this.walletModel.findOneAndUpdate(
      { _id: wallet._id, balance: { $gte: amount } },
      { $inc: { balance: -amount } },
      { new: true },
    );

    if (!debited) {
      throw new BadRequestException('Insufficient balance');
    }

    let userSynced = false;
    try {
      await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: -amount } });
      userSynced = true;

      await this.transactionModel.create({
        wallet: wallet._id,
        amount,
        type: TransactionType.DEBIT,
        description,
        actionType,
        actionBy,
        proofOfTransaction,
      });
    } catch (error) {
      // Put the money back before rethrowing: a failed log must not charge the customer.
      await this.walletModel.updateOne({ _id: wallet._id }, { $inc: { balance: amount } }).catch(() => undefined);
      if (userSynced) {
        await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: amount } }).catch(() => undefined);
      }
      this.logger?.error?.(`Debit reversed for ${userId} after ledger failure: ${(error as any)?.message || error}`);
      throw error;
    }

    if (actionType === 'manual') {
      try {
        const user = await this.userModel.findById(userId);
        if (user && user.email) {
          await this.emailService.sendManualPayoutReceipt(user.email, amount, description, proofOfTransaction);
        }
      } catch (e) {
        console.error(`Failed to send manual payout receipt to user ${userId}:`, e);
      }
    }
  }

  async forceDebitWallet(
    userId: string,
    amount: number,
    description: string,
  ): Promise<void> {
    const wallet = await this.getOrCreateWallet(userId);
    
    wallet.balance -= amount;
    await wallet.save();

    await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: -amount } });

    await this.transactionModel.create({
      wallet: wallet._id,
      amount,
      type: TransactionType.DEBIT,
      description,
      actionType: 'automatic',
    });
  }

  async updatePreferences(userId: string, preference: PayoutPreference, bankDetails?: any, metadata?: any, bankAccounts?: any[]): Promise<WalletDocument> {
    const wallet = await this.getOrCreateWallet(userId);
    wallet.payoutPreference = preference;
    if (bankDetails !== undefined) {
      wallet.bankDetails = bankDetails;
      await this.vendorModel.updateOne({ owner: new Types.ObjectId(userId) }, { $set: { bankDetails } }, { runValidators: false });
    }
    if (bankAccounts !== undefined) {
      wallet.bankAccounts = bankAccounts;
    }
    if (metadata !== undefined) {
      wallet.metadata = { ...wallet.metadata, ...metadata };
      wallet.markModified('metadata');
    }
    wallet.markModified('bankAccounts');
    return wallet.save();
  }

  /**
   * The account a payout goes to.
   *
   * The name is resolved by Paystack rather than typed by the user: a name typed by hand is how money
   * ends up sent to an account that is not the person's. If the bank cannot be resolved the details are
   * not saved, so a member never believes they are set up when they are not.
   */
  async savePayoutAccount(
    userId: string,
    body: { accountNumber: string; bankCode: string; bankName?: string; accountName?: string },
  ) {
    const accountNumber = String(body.accountNumber || '').replace(/\s/g, '');
    const bankCode = String(body.bankCode || '').trim();
    if (!/^\d{10}$/.test(accountNumber)) {
      throw new BadRequestException('A Nigerian account number is 10 digits');
    }
    if (!bankCode) throw new BadRequestException('Choose your bank');

    const wallet = await this.getOrCreateWallet(userId);

    // Never trust the name the client sends: the whole point is that the bank says who owns the number.
    let accountName = '';
    if (!accountName) {
      try {
        const resolved: any = await this.paystackService.resolveAccount(accountNumber, bankCode);
        accountName = resolved?.data?.account_name || resolved?.account_name || '';
      } catch {
        throw new BadRequestException(
          'We could not confirm that account. Check the number and bank, then try again.',
        );
      }
    }
    if (!accountName) throw new BadRequestException('That account could not be confirmed');

    wallet.bankDetails = {
      bankName: body.bankName || '',
      bankCode,
      accountNumber,
      accountName,
    };
    (wallet as any).payoutAccountVerifiedAt = new Date();
    await wallet.save();

    return { ...wallet.bankDetails, verified: true };
  }

  /**
   * The payout account, wherever it was saved.
   *
   * There are two homes for this: `bankDetails` (written by the payout-account endpoint) and `bankAccounts[]`
   * (written by the wallet preferences screen). Reading only one of them is why a member with a saved account
   * looked like they had none, and why a withdrawal could fail with "payout preferences not set".
   */
  private resolvePayoutAccount(wallet: any) {
    const details = wallet?.bankDetails || null;
    if (details?.accountNumber && details?.bankCode) return details;

    const accounts: any[] = Array.isArray(wallet?.bankAccounts) ? wallet.bankAccounts : [];
    const chosen = accounts.find((a) => a?.isActive) || accounts[0];
    if (chosen?.accountNumber && chosen?.bankCode) return chosen;

    return null;
  }

  async getPayoutAccount(userId: string) {
    const wallet = await this.getOrCreateWallet(userId);
    const details = this.resolvePayoutAccount(wallet);
    return {
      ...(details || {}),
      verified: Boolean(details),
      balance: wallet.balance || 0,
    };
  }

  /** What a withdrawal will cost before it is requested, so the vendor sees the same numbers the payout will use. */
  withdrawalQuote(amount: number, instant: boolean, preference?: string): { amount: number; fee: number; net: number; speed: string } {
    const value = Math.max(0, Math.round(Number(amount) || 0));
    let fee = 0;
    let speed = 'monthly';
    if (instant) {
      fee = Math.max(50, Math.round(value * 0.01));
      speed = 'instant';
    } else if (preference === PayoutPreference.DAILY) {
      fee = Math.round(value * 0.005);
      speed = 'daily';
    }
    return { amount: value, fee, net: Math.max(0, value - fee), speed };
  }

  async withdrawFunds(userId: string, amount: number, userEmail: string, userName: string, selectedBankAccount?: { accountNumber: string, bankCode: string }, isInstant?: boolean): Promise<void> {
    const wallet = await this.getWallet(userId);

    const setting = await this.systemSettingModel.findOne({ key: 'errander_minimum_payout' });
    let minPayout = setting?.value?.amount ? Number(setting.value.amount) : 1000; // default 1000
    let processingFee = 0;

    /*
     * One fee per speed, stated plainly.
     *
     * Instant costs 1% (at least N50); daily costs 0.5%; monthly is free. Previously a flat N50 and a 1% deduction were charged for the same instant payout — two fees for one
     * service, neither shown to the vendor.
     */
    if (isInstant) {
      minPayout = Math.max(minPayout, 5000);
      processingFee = Math.max(50, Math.round(amount * 0.01));
    } else if (wallet.payoutPreference === PayoutPreference.DAILY) {
      minPayout = Math.max(minPayout, 5000);
      processingFee = Math.round(amount * 0.005);
    } else if (wallet.payoutPreference === PayoutPreference.MONTHLY) {
      minPayout = 100;
      processingFee = 0;
    }

    if (amount < minPayout) {
      throw new BadRequestException(`Minimum payout amount for this settlement frequency is ₦${minPayout.toLocaleString()}`);
    }

    // Claim a short lock first. Two requests arriving together both pass any check before
    // either writes, so the only reliable guard is an atomic claim on the wallet itself.
    const claimed = await this.walletModel.findOneAndUpdate(
      {
        _id: wallet._id,
        $or: [
          { withdrawalLockAt: null },
          { withdrawalLockAt: { $exists: false } },
          { withdrawalLockAt: { $lt: new Date(Date.now() - 30 * 1000) } },
        ],
      },
      { $set: { withdrawalLockAt: new Date() } },
      { new: true },
    );
    if (!claimed) {
      throw new BadRequestException('A withdrawal is already being processed. Please wait a moment.');
    }

    // Two protections, both learned from the same incident.
    //
    // 1. A repeated request. Two identical withdrawals once arrived two milliseconds apart
    //    from a double tap, and both were later approved. A pending request of the same
    //    amount from the last few minutes means this is a retry, not a second intent.
    const recentDuplicate = await this.transactionModel.findOne({
      wallet: wallet._id,
      'metadata.isPayoutRequest': true,
      amount: { $gte: amount - processingFee },
      status: TransactionStatus.PENDING,
      createdAt: { $gte: new Date(Date.now() - 2 * 60 * 1000) },
    });
    if (recentDuplicate) {
      throw new BadRequestException('A withdrawal of this amount was just requested. Please wait for it to be reviewed.');
    }

    // 2. The balance check and the debit used to be a read followed by a write, so two
    //    requests arriving together both saw the old balance and one debit was lost — the
    //    transaction was recorded but the money never left. Deducting atomically means only
    //    one of them can succeed.
    const debited = await this.walletModel.findOneAndUpdate(
      { _id: wallet._id, balance: { $gte: amount } },
      { $inc: { balance: -amount } },
      { new: true },
    );
    if (!debited) {
      throw new BadRequestException('Insufficient balance in wallet');
    }
    wallet.balance = debited.balance;

    const transferAmount = amount - processingFee;
    if (transferAmount <= 0) {
      throw new BadRequestException('That amount does not cover the processing fee. Try a larger withdrawal.');
    }

    const savedAccount: any = this.resolvePayoutAccount(wallet);
    const targetBankCode = selectedBankAccount?.bankCode || savedAccount?.bankCode;
    const targetAccountNumber = selectedBankAccount?.accountNumber || savedAccount?.accountNumber;

    if (!targetBankCode || !targetAccountNumber) {
      throw new BadRequestException('Add a bank account before withdrawing');
    }

    // Generate a reference
    const reference = `WD-${uuidv4().slice(0, 8).toUpperCase()}`;

    // Already deducted atomically above; only the user mirror is adjusted here.
    await this.userModel.findByIdAndUpdate(userId, { $inc: { walletBalance: -amount } });

    /*
     * No separate fee transaction. The fee is already visible as the gap between the amount deducted and the amount transferred, and recording it again made the ledger
     * read lower than the wallet for every withdrawal that carried one.
     */
    // Log Transaction for the net payout (Queued for automated processing)
    const transaction = await this.transactionModel.create({
      wallet: wallet._id,
      amount: transferAmount,
      type: TransactionType.DEBIT,
      status: TransactionStatus.PENDING,
      description: isInstant ? `Instant withdrawal request: ${reference}` : `Withdrawal request: ${reference}`,
      reference,
      metadata: { 
        isPayoutRequest: true,
        isInstant: !!isInstant,
        userName,
        userEmail,
        bankCode: targetBankCode, 
        accountNumber: targetAccountNumber,
        feeDeducted: processingFee
      },
    });

    // Tell the operator on WhatsApp, so a withdrawal never sits unseen.
    //
    // Two identical requests once arrived two milliseconds apart and were approved without
    // anyone noticing they were a double tap. A message with both the amount and the
    // remaining balance makes that obvious without opening the admin.
    this.notificationsService
      .sendWhatsApp(
        WITHDRAWAL_ALERT_PHONE,
        [
          'Hi there, Erranders Bot here 👋',
          '',
          'A withdrawal was just requested.',
          '',
          `${userName} (${userEmail || 'no email'})`,
          `Amount: NGN ${Number(amount).toLocaleString()}`,
          `Reference: ${reference}`,
          `Wallet balance left: NGN ${Number(wallet.balance).toLocaleString()}`,
          isInstant ? 'Instant payout' : 'Standard settlement',
          '',
          '— Erranders Bot',
        ].join('\n'),
      )
      .catch((e) => console.warn(`Withdrawal WhatsApp alert failed: ${e?.message || e}`));

    // Released as soon as the request is recorded; a failure elsewhere should not lock the
    // wallet out for the full 30 seconds.
    await this.walletModel
      .updateOne({ _id: wallet._id }, { $set: { withdrawalLockAt: null } })
      .catch(() => {});

    if (userEmail) {
      await this.emailService.sendWithdrawalRequested(userEmail, transferAmount, reference).catch(e => console.warn(`Failed to send withdrawal requested email: ${e.message}`));
    }

    if (isInstant) {
      try {
        await this.approvePayoutRequest(transaction._id.toString());
      } catch (error: any) {
        // approvePayoutRequest already handles the single wallet balance refund, status update, and notification
        throw error;
      }
    }
  }

  async approvePayoutRequest(transactionId: string, pin?: string): Promise<void> {
    /*
     * Money leaves on this call, so it needs a second factor the admin holds. The PIN is configured in settings and defaults to 101010; a wrong PIN closes the attempt before
     * Paystack is touched.
     */
    const security = await this.systemSettingModel.findOne({ key: 'payout_security' }).lean().exec();
    const adminSettings = await this.systemSettingModel.findOne({ key: 'custom_errand' }).lean().exec();
    const expectedPin = String(
      (security as any)?.value?.approvalPin
      || (adminSettings as any)?.value?.withdrawalApprovalPin
      || '101010',
    );
    if (String(pin || '').trim() !== expectedPin) {
      throw new BadRequestException('That approval PIN is not correct. The payout was not sent.');
    }

    const transaction = await this.transactionModel.findById(transactionId).populate({
      path: 'wallet',
      populate: { path: 'owner' }
    });

    if (!transaction || transaction.type !== TransactionType.DEBIT || transaction.status !== TransactionStatus.PENDING) {
      throw new BadRequestException('That payout request is no longer pending. Refresh and check your wallet.');
    }

    if (!transaction.metadata?.bankCode || !transaction.metadata?.accountNumber) {
      throw new BadRequestException('This payout has no bank account attached. Add one, then request the withdrawal again.');
    }

    const isTestKey = process.env.PAYSTACK_SECRET_KEY?.startsWith('sk_test');
    const useMock = Boolean(isTestKey || process.env.USE_MOCK_PAYOUT === 'true');

    if (useMock) {
      transaction.status = TransactionStatus.COMPLETED;
      transaction.description = `Withdrawal (Mock): ${transaction.reference}`;
      transaction.metadata = { ...transaction.metadata, mock: true, approvedAt: new Date().toISOString() };
      await transaction.save();
      await this.sendPayoutReceiptWhatsApp(transaction);
      return;
    }

    // Resolve bank account first to get account name if needed, then create recipient
    const recipient = await this.paystackService.createTransferRecipient({
      name: transaction.metadata.userName || 'Erranders User',
      account_number: transaction.metadata.accountNumber,
      bank_code: transaction.metadata.bankCode,
    });

    const isInstant = transaction.metadata.isInstant === true;
    const payoutAmount = transaction.amount;

    // Initiate Paystack Transfer
    try {
      const transfer = await this.paystackService.initiateTransfer({
        amount: payoutAmount,
        reference: transaction.reference as string,
        recipient: recipient.recipient_code,
        reason: `Withdrawal from Erranders Wallet - ${transaction.reference}`,
      });

      if ((transfer as any).status !== true && (transfer as any).status !== 'success') {
        // Paystack's own words: it knows why the transfer was refused, and the sender needs to hear it.
        throw new BadGatewayException(
          (transfer as any).message || 'Paystack could not start the transfer. Try again in a moment.',
        );
      }

      const transferData = (transfer as any)?.data;
      if (transferData?.status === 'success') {
        transaction.status = TransactionStatus.COMPLETED;
        transaction.metadata = { 
          ...transaction.metadata, 
          paystackReference: transaction.reference, 
          transferCode: transferData.transfer_code,
          approvedAt: new Date().toISOString()
        };
        await transaction.save();
        await this.sendPayoutReceiptWhatsApp(transaction);
      } else {
        transaction.metadata = { 
          ...transaction.metadata, 
          paystackReference: transaction.reference, 
          transferCode: transferData?.transfer_code,
          approvedAt: new Date().toISOString()
        };
        // Keep it pending until webhook confirms, but update metadata
        await transaction.save();
      }
    } catch (error: any) {
      // If Paystack rejects it immediately (e.g. insufficient funds in business wallet)
      transaction.status = TransactionStatus.FAILED;
      transaction.description = `Payout failed: ${error.message}`;
      await transaction.save();

      // A payout that never left leaves no trace: the debit is removed, not reversed. The balance is restored below.
      await this.transactionModel.deleteOne({ _id: transaction._id }).catch(() => undefined);

      // Refund the wallet balance.
      const wallet = transaction.wallet as any;
      if (wallet) {
        wallet.balance += transaction.amount;
        await wallet.save();

        // Refund the user's walletBalance
        if (wallet.owner) {
          await this.userModel.findByIdAndUpdate(wallet.owner._id || wallet.owner, {
            $inc: { walletBalance: transaction.amount },
          });
        }
      }

      const ownerEmail = transaction.metadata?.userEmail || (wallet.owner && wallet.owner.email);
      if (ownerEmail) {
        await this.emailService.sendPayoutFailed(ownerEmail, transaction.amount, error.message || 'Processing failed').catch(e => console.warn(`Failed to send payout failed email: ${e.message}`));
      }

      throw error;
    }
  }

  async markPayoutAsPaid(transactionId: string): Promise<void> {
    const transaction = await this.transactionModel.findById(transactionId).populate({
      path: 'wallet',
      populate: { path: 'owner' }
    });
    
    if (!transaction || transaction.type !== TransactionType.DEBIT || transaction.status !== TransactionStatus.PENDING) {
      throw new BadRequestException('That payout request is no longer pending. Refresh and check your wallet.');
    }

    transaction.status = TransactionStatus.COMPLETED;
    transaction.description = transaction.description + ' (Manual Completion)';
    transaction.metadata = { 
      ...transaction.metadata, 
      manualCompletion: true,
      approvedAt: new Date().toISOString()
    };
    
    await transaction.save();

    // Aggressively ensure payout sends an email
    const owner = (transaction.wallet as any)?.owner;
    if (owner && owner.email) {
      await this.emailService.sendPayoutSuccessful(owner.email, transaction.amount, transaction.reference || transactionId);
    }
    await this.sendPayoutReceiptWhatsApp(transaction);
  }

  async rejectPayoutRequest(transactionId: string): Promise<void> {
    const transaction = await this.transactionModel.findById(transactionId).populate({
      path: 'wallet',
      populate: { path: 'owner' }
    });
    
    if (!transaction || transaction.type !== TransactionType.DEBIT || transaction.status !== TransactionStatus.PENDING) {
      throw new BadRequestException('That payout request is no longer pending. Refresh and check your wallet.');
    }

    // Mark transaction as failed/rejected
    transaction.status = TransactionStatus.FAILED;
    transaction.description = `Withdrawal rejected: ${transaction.reference}`;
    transaction.metadata = { ...transaction.metadata, rejectedAt: new Date().toISOString() };
    await transaction.save();

    // Refund the wallet
    const wallet = await this.walletModel.findById((transaction.wallet as any)._id || transaction.wallet);
    if (wallet) {
      wallet.balance += transaction.amount;
      await wallet.save();
    }

    const owner = (transaction.wallet as any)?.owner;
    if (owner && owner.email) {
      await this.emailService.sendPayoutFailed(owner.email, transaction.amount, 'Rejected by Administration');
    }
  }

  /**
   * Generates a PDF receipt for a transaction.
   */
  async generateReceipt(transactionId: string): Promise<Buffer> {
    const transaction = await this.transactionModel.findById(transactionId).populate({
      path: 'wallet',
      populate: { path: 'owner' }
    });

    if (!transaction) {
      throw new NotFoundException('Transaction not found');
    }

    const PDFDocument = require('pdfkit');
    const https = require('https');

    // Fetch the Erranders logo
    const fetchImage = (url: string): Promise<Buffer> => {
      return new Promise((resolve, reject) => {
        https.get(url, (res: any) => {
          if (res.statusCode !== 200) {
            return reject(new Error(`Failed to fetch image, status code: ${res.statusCode}`));
          }
          const data: Buffer[] = [];
          res.on('data', (chunk: Buffer) => data.push(chunk));
          res.on('end', () => resolve(Buffer.concat(data)));
        }).on('error', reject);
      });
    };

    let logoBuffer: Buffer | null = null;
    try {
      logoBuffer = await fetchImage('https://res.cloudinary.com/dfpabtrke/image/upload/v1789756765/logo-light_viqheq.png');
    } catch (e) {
      console.error('Failed to fetch logo for receipt', e);
    }
    
    return new Promise((resolve, reject) => {
      try {
        const doc = new PDFDocument({ margin: 0, size: 'A4' });
        const buffers: Buffer[] = [];
        
        doc.on('data', buffers.push.bind(buffers));
        doc.on('end', () => resolve(Buffer.concat(buffers)));

        const brandColor = '#FF5C1A';
        const brandBlue = '#0D1B2A'; // A dark navy blue for text
        const lightGray = '#9CA3AF';
        const borderGray = '#E5E7EB';

        // --- Logo & Top Right Element ---
        if (logoBuffer && logoBuffer.length > 0) {
          doc.image(logoBuffer, 50, 40, { width: 140 });
        } else {
          doc.fillColor(brandColor).fontSize(28).font('Helvetica-Bold').text('Erranders', 50, 45);
        }

        // Top right decorative slash and text
        doc.moveTo(480, 40).lineTo(440, 90).lineWidth(4).strokeColor(brandColor).stroke();
        doc.fillColor(brandColor).fontSize(10).font('Helvetica-Bold').text('more than logistics', 460, 80, { width: 100 });

        // --- Title ---
        doc.fillColor(brandBlue)
           .fontSize(24)
           .font('Helvetica-Bold')
           .text('Transaction Receipt', 0, 130, { align: 'center', width: 595 });

        // --- Subtitle ---
        const generationDate = new Date().toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(',', '');
        doc.fillColor(lightGray)
           .fontSize(10)
           .font('Helvetica')
           .text(`Generated from Erranders on ${generationDate}`, 0, 160, { align: 'center', width: 595 });

        // --- Helper for Rows ---
        let currentY = 200;
        const leftX = 80;
        const rightX = 250;
        
        const drawRow = (label: string, value: string | string[], valueColor: string = brandBlue) => {
          doc.fillColor(brandColor).fontSize(11).font('Helvetica-Bold').text(label, leftX, currentY);
          
          doc.fillColor(valueColor).fontSize(11).font('Helvetica');
          if (Array.isArray(value)) {
            value.forEach((v, index) => {
              if (index === 0) doc.font('Helvetica-Bold'); else doc.font('Helvetica');
              doc.text(v, rightX, currentY + (index * 15));
            });
            currentY += (value.length * 15) + 15;
          } else {
            doc.text(value, rightX, currentY, { width: 280 });
            currentY += doc.heightOfString(value, { width: 280 }) + 15;
          }
          
          doc.moveTo(leftX, currentY - 5).lineTo(515, currentY - 5).lineWidth(0.5).strokeColor(borderGray).stroke();
          currentY += 15;
        };

        // --- Data Extraction ---
        const txDate = new Date((transaction as any).createdAt).toLocaleString('en-GB', { day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit', second: '2-digit' }).replace(',', '');
        
        const walletOwner: any = transaction.wallet && (transaction.wallet as any).owner;
        const userName = walletOwner ? `${walletOwner.firstName} ${walletOwner.lastName}` : (transaction.metadata?.userName || 'Erranders User');
        
        const isDebit = transaction.type === 'debit';
        const sender = isDebit ? userName : 'Erranders Inc.';
        
        let beneficiary: string | string[] = isDebit ? 'Erranders Inc.' : userName;
        
        // If it's a payout to a bank, show bank details
        if (transaction.metadata?.isPayoutRequest) {
          beneficiary = [
            userName,
            transaction.metadata.accountNumber || '',
            transaction.metadata.bankCode ? `Bank Code: ${transaction.metadata.bankCode}` : ''
          ].filter(Boolean);
        }

        // --- Draw Rows ---
        drawRow('Transaction Amount', `N${transaction.amount.toLocaleString()}`);
        drawRow('Transaction Type', transaction.type.toUpperCase());
        drawRow('Transaction Date', txDate);
        drawRow('Sender', sender);
        drawRow('Beneficiary', beneficiary);
        drawRow('Remark', transaction.description || 'Wallet Transaction');
        drawRow('Transaction Reference', transaction.reference || transaction._id.toString());
        drawRow('Transaction Status', transaction.status.toUpperCase(), transaction.status === TransactionStatus.COMPLETED ? brandBlue : '#ef4444');

        // --- Footer ---
        currentY += 20;
        doc.fillColor(lightGray).fontSize(9).font('Helvetica')
           .text('If you have any questions or would like more information, please call our 24-hour Contact Centre on ', leftX, currentY, { continued: true })
           .fillColor(brandBlue).text('0700 000 0000', { continued: true })
           .fillColor(lightGray).text(' or send an email to ')
           .fillColor(brandBlue).text('support@erranders.com', { underline: true });
           
        doc.fillColor(lightGray).text('Thank you for choosing Erranders.', leftX, currentY + 30);
        
        doc.fillColor(borderGray).text('Logistics | Delivery | Escrow | Food', leftX, currentY + 60);

        doc.end();
      } catch (err) {
        reject(err);
      }
    });
  }

  /**
   * Called by the webhook when a payout succeeds.
   * Marks the pending withdrawal transaction as COMPLETED.
   */
  async updateTransactionStatus(reference: string, status: TransactionStatus): Promise<void> {
    const transaction = await this.transactionModel.findOne({
      'metadata.paystackReference': reference,
    }).populate({
      path: 'wallet',
      populate: { path: 'owner' }
    });
    
    if (transaction) {
      transaction.status = status;
      await transaction.save();

      if (status === TransactionStatus.COMPLETED) {
        const owner = (transaction.wallet as any)?.owner;
        if (owner && owner.email) {
          await this.emailService.sendPayoutSuccessful(owner.email, transaction.amount, transaction.reference || reference);
        }
        await this.sendPayoutReceiptWhatsApp(transaction);
      }
    }
  }

  /**
   * Sends an automated WhatsApp payment receipt to the Vendor or Errand Ninja
   * upon successful approval and settlement of their payout.
   */
  async sendPayoutReceiptWhatsApp(transaction: any): Promise<boolean> {
    try {
      if (!transaction) return false;
      if (transaction.metadata?.whatsappReceiptSentAt) {
        return false; // Prevent duplicate receipt messages
      }

      let wallet = transaction.wallet;
      let owner = wallet?.owner;
      if (!owner || typeof owner === 'string') {
        const fullTx = await this.transactionModel.findById(transaction._id).populate({
          path: 'wallet',
          populate: { path: 'owner' },
        });
        if (fullTx) {
          transaction = fullTx;
          wallet = fullTx.wallet;
          owner = (wallet as any)?.owner;
        }
      }

      if (!owner) {
        this.logger.warn(`Cannot send WhatsApp payout receipt for tx ${transaction._id}: owner not found`);
        return false;
      }

      const phone = owner.phone || owner.phoneNumber || transaction.metadata?.userPhone;
      if (!phone) {
        this.logger.warn(`Cannot send WhatsApp payout receipt for tx ${transaction._id}: no phone number for ${owner.email}`);
        return false;
      }

      let recipientName = transaction.metadata?.userName;
      if (!recipientName) {
        if (owner.role === 'vendor') {
          const vendor = await this.vendorModel.findOne({ user: owner._id });
          recipientName = vendor?.businessName || vendor?.storeName;
        }
      }
      if (!recipientName) {
        recipientName = `${owner.firstName || ''} ${owner.lastName || ''}`.trim() || 'Partner';
      }

      const bankName =
        transaction.metadata?.bankName ||
        wallet?.bankDetails?.bankName ||
        (wallet?.bankAccounts && wallet.bankAccounts[0]?.bankName) ||
        'Direct Bank Transfer';

      const accountNumber =
        transaction.metadata?.accountNumber ||
        wallet?.bankDetails?.accountNumber ||
        (wallet?.bankAccounts && wallet.bankAccounts[0]?.accountNumber);

      const accountName =
        transaction.metadata?.accountName ||
        wallet?.bankDetails?.accountName ||
        (wallet?.bankAccounts && wallet.bankAccounts[0]?.accountName);

      const sent = await this.notificationsService.sendPayoutReceipt(phone, {
        recipientName,
        role: owner.role || 'partner',
        amount: transaction.amount,
        reference: transaction.reference || transaction._id.toString(),
        bankName,
        accountNumber,
        accountName,
        paidAt: new Date(),
      });

      if (sent) {
        transaction.metadata = {
          ...transaction.metadata,
          whatsappReceiptSentAt: new Date().toISOString(),
        };
        await this.transactionModel.updateOne(
          { _id: transaction._id },
          { $set: { 'metadata.whatsappReceiptSentAt': new Date().toISOString() } },
        );
        this.logger.log(`WhatsApp payout receipt successfully sent to ${phone} for ${recipientName} (Ref: ${transaction.reference})`);
      }

      return sent;
    } catch (error: any) {
      this.logger.error(`Error sending WhatsApp payout receipt for tx ${transaction?._id}: ${error.message}`);
      return false;
    }
  }

  /**
   * Called by the webhook when a payout fails.
   * Refunds the wallet balance and marks the transaction as FAILED.
   */
  async handleFailedPayout(reference: string): Promise<void> {
    const transaction = await this.transactionModel.findOne({
      'metadata.paystackReference': reference,
    }).populate({
      path: 'wallet',
      populate: { path: 'owner' }
    });
    if (!transaction) return;

    // Mark transaction as failed
    transaction.status = TransactionStatus.FAILED;
    transaction.description += ' (FAILED — refunded)';
    await transaction.save();

    // Refund the wallet
    const wallet = await this.walletModel.findById((transaction.wallet as any)._id || transaction.wallet);
    if (wallet) {
      wallet.balance += transaction.amount;
      await wallet.save();

      // Refund the user's walletBalance
      if (wallet.owner) {
        await this.userModel.findByIdAndUpdate(wallet.owner, { 
          $inc: { walletBalance: transaction.amount } 
        });
      }
    }

    const owner = (transaction.wallet as any)?.owner;
    if (owner && owner.email) {
      await this.emailService.sendPayoutFailed(owner.email, transaction.amount, 'Transfer failed at provider');
    }
  }

  async getAllTransactions(
    page: number = 1,
    limit: number = 50,
    startDate?: string,
    endDate?: string,
    status?: string,
    search?: string,
    sortBy?: string,
    sortOrder?: string,
    exportAsCsv?: boolean,
    type?: string,
    category?: string,
    userRole?: string,
    userId?: string
  ): Promise<{ transactions: any[], total: number, page: number, limit: number } | string> {
    const query: any = {};

    if (userId) {
      const wallet = await this.walletModel.findOne({ owner: userId }).select('_id');
      if (wallet) {
        query.wallet = wallet._id;
      } else {
        // If user has no wallet, return empty result
        query.wallet = null;
      }
    } else if (userRole && userRole !== 'all') {
      const users = await this.userModel.find({ role: userRole }).select('_id');
      const userIds = users.map(u => u._id);
      const wallets = await this.walletModel.find({ owner: { $in: userIds } }).select('_id');
      const walletIds = wallets.map(w => w._id);
      query.wallet = { $in: walletIds };
    }

    if (type) {
      query.type = type;
    }

    if (category === 'payout_requests') {
      query.type = 'debit';
      query['metadata.isPayoutRequest'] = true;
    }

    if (startDate || endDate) {
      query.createdAt = {};
      if (startDate) query.createdAt.$gte = new Date(startDate);
      if (endDate) {
        const end = new Date(endDate);
        end.setHours(23, 59, 59, 999);
        query.createdAt.$lte = end;
      }
    }

    if (status) {
      query.status = status;
    }

    if (search) {
      query.$or = [
        { reference: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } }
      ];
    }

    let sort: any = { createdAt: -1 };
    if (sortBy) {
      // mapping frontend sortKeys to DB fields
      let dbSortKey = sortBy;
      if (sortBy === 'amount') dbSortKey = 'amount';
      else if (sortBy === 'date') dbSortKey = 'createdAt';
      else if (sortBy === 'type') dbSortKey = 'type';
      else if (sortBy === 'status') dbSortKey = 'status';
      
      sort = {};
      sort[dbSortKey] = sortOrder === 'asc' ? 1 : -1;
    }

    if (exportAsCsv) {
      const transactions = await this.transactionModel
        .find(query)
        .populate({
          path: 'wallet',
          populate: { path: 'owner', select: 'firstName lastName email role' }
        })
        .sort(sort);

      const header = ['ID', 'Date', 'Amount', 'Type', 'Status', 'Description', 'Reference', 'User Name', 'User Email'].join(',');
      const rows = transactions.map(t => {
        const owner = (t.wallet as any)?.owner;
        return [
          t._id.toString(),
          (t as any).createdAt ? (t as any).createdAt.toISOString() : '',
          t.amount,
          t.type,
          t.status,
          `"${(t.description || '').replace(/"/g, '""')}"`,
          t.reference || '',
          owner ? `"${owner.firstName} ${owner.lastName}"` : '',
          owner ? owner.email : ''
        ].join(',');
      });

      return [header, ...rows].join('\n');
    }

    const skip = (page - 1) * limit;
    const [transactions, total] = await Promise.all([
      this.transactionModel
        .find(query)
        .populate({
          path: 'wallet',
          populate: { path: 'owner', select: 'firstName lastName email role' }
        })
        .sort(sort)
        .skip(skip)
        .limit(limit),
      this.transactionModel.countDocuments(query)
    ]);

    return { transactions, total, page, limit };
  }

  async getGlobalStats() {
    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate());
    const startOfYesterday = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 1);

    const [walletAccruals, transactionStats, highestSpender, todaysVol, yesterdaysVol, orderStats, highestPoints, topVendor, topErrander] = await Promise.all([
      // 1. Wallet Accruals by Role (Total Earned / Balances)
      this.walletModel.aggregate([
        {
          $lookup: {
            from: 'users',
            localField: 'owner',
            foreignField: '_id',
            as: 'ownerDoc'
          }
        },
        { $unwind: { path: '$ownerDoc', preserveNullAndEmptyArrays: false } },
        {
          $group: {
            _id: '$ownerDoc.role',
            totalAccrued: { $sum: '$totalEarned' },
            currentBalance: { $sum: '$balance' }
          }
        }
      ]),
      
      // 2. Transaction Stats by Role and Type (Funding, Usage, Payouts)
      this.transactionModel.aggregate([
        { $match: { status: TransactionStatus.COMPLETED } },
        {
          $lookup: {
            from: 'wallets',
            localField: 'wallet',
            foreignField: '_id',
            as: 'walletDoc'
          }
        },
        { $unwind: { path: '$walletDoc', preserveNullAndEmptyArrays: false } },
        {
          $lookup: {
            from: 'users',
            localField: 'walletDoc.owner',
            foreignField: '_id',
            as: 'ownerDoc'
          }
        },
        { $unwind: { path: '$ownerDoc', preserveNullAndEmptyArrays: false } },
        {
          $group: {
            _id: { role: '$ownerDoc.role', type: '$type' },
            totalAmount: { $sum: '$amount' }
          }
        }
      ]),
      
      // 3. Highest Spender
      this.transactionModel.aggregate([
        { $match: { type: TransactionType.DEBIT, status: TransactionStatus.COMPLETED } },
        { $group: { _id: '$wallet', totalSpent: { $sum: '$amount' } } },
        { $sort: { totalSpent: -1 } },
        { $limit: 1 },
        {
          $lookup: { from: 'wallets', localField: '_id', foreignField: '_id', as: 'wallet' }
        },
        { $unwind: { path: '$wallet', preserveNullAndEmptyArrays: true } },
        {
          $lookup: { from: 'users', localField: 'wallet.owner', foreignField: '_id', as: 'owner' }
        },
        { $unwind: { path: '$owner', preserveNullAndEmptyArrays: true } },
        { $project: { _id: 0, totalSpent: 1, owner: { firstName: 1, lastName: 1, email: 1, avatar: 1 } } }
      ]),
      
      // 4. Today's Volume (Total successful credits)
      this.transactionModel.aggregate([
        { $match: { type: TransactionType.CREDIT, status: TransactionStatus.COMPLETED, createdAt: { $gte: startOfToday } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      
      // 5. Yesterday's Volume
      this.transactionModel.aggregate([
        { $match: { type: TransactionType.CREDIT, status: TransactionStatus.COMPLETED, createdAt: { $gte: startOfYesterday, $lt: startOfToday } } },
        { $group: { _id: null, total: { $sum: '$amount' } } }
      ]),
      
      // 6. Platform Share directly from Orders
      this.orderModel.aggregate([
        { $match: { status: 'delivered' } }, // Only count completed orders
        {
          $group: {
            _id: '$type', // 'marketplace' or 'custom_errand'
            totalPlatformShare: { $sum: '$platformShare' }
          }
        }
      ]),
      
      // 7. Highest Points Student
      this.userModel.find({ role: 'student' }).sort({ points: -1 }).limit(1).select('firstName lastName email avatar points totalOrders').lean(),

      // 8. Top Vendor (by total earned)
      this.walletModel.aggregate([
        { $lookup: { from: 'users', localField: 'owner', foreignField: '_id', as: 'owner' } },
        { $unwind: '$owner' },
        { $match: { 'owner.role': 'vendor' } },
        { $sort: { totalEarned: -1 } },
        { $limit: 1 },
        { $project: { _id: 0, totalEarned: 1, owner: { firstName: 1, lastName: 1, email: 1, avatar: 1 } } }
      ]),

      // 9. Top Errander (by total earned)
      this.walletModel.aggregate([
        { $lookup: { from: 'users', localField: 'owner', foreignField: '_id', as: 'owner' } },
        { $unwind: '$owner' },
        { $match: { 'owner.role': { $in: ['errander', 'dispatcher'] } } },
        { $sort: { totalEarned: -1 } },
        { $limit: 1 },
        { $project: { _id: 0, totalEarned: 1, owner: { firstName: 1, lastName: 1, email: 1, avatar: 1 } } }
      ])
    ]);

    // Parse the results
    let vendorAccrued = 0;
    let dispatcherAccrued = 0;
    
    walletAccruals.forEach(stat => {
      if (stat._id === 'vendor') vendorAccrued = stat.totalAccrued;
      if (stat._id === 'errander' || stat._id === 'dispatcher') dispatcherAccrued = stat.totalAccrued;
    });

    let studentFunding = 0;
    let studentUsage = 0;
    let totalPaidOut = 0; // Withdrawals by vendors/dispatchers
    let vendorPaidOut = 0;
    let dispatcherPaidOut = 0;

    transactionStats.forEach(stat => {
      const role = stat._id.role;
      const type = stat._id.type;
      
      if (role === 'user' || role === 'student') {
        if (type === TransactionType.CREDIT) studentFunding += stat.totalAmount;
        if (type === TransactionType.DEBIT) studentUsage += stat.totalAmount;
      }
      
      if (role === 'vendor' && type === TransactionType.DEBIT) {
        vendorPaidOut += stat.totalAmount;
        totalPaidOut += stat.totalAmount;
      }
      
      if ((role === 'errander' || role === 'dispatcher') && type === TransactionType.DEBIT) {
        dispatcherPaidOut += stat.totalAmount;
        totalPaidOut += stat.totalAmount;
      }
    });

    // Total Volume = Total Funding
    const totalVolume = studentFunding;
    
    // Platform Revenue = From Orders
    let platformMarketplace = 0;
    let platformCustomErrands = 0;
    
    orderStats.forEach((stat: any) => {
      if (stat._id === 'marketplace' || stat._id === 'regular') platformMarketplace = stat.totalPlatformShare || 0;
      if (stat._id === 'custom_errand') platformCustomErrands = stat.totalPlatformShare || 0;
    });

    const totalCommissions = platformMarketplace + platformCustomErrands;

    return {
      totalVolume,
      totalCommissions,
      platformMarketplace,
      platformCustomErrands,
      vendorAccrued,
      dispatcherAccrued,
      totalPaidOut,
      vendorPaidOut,
      dispatcherPaidOut,
      studentFunding,
      studentUsage,
      highestPurchaseUser: highestSpender[0] || null,
      highestPointsUser: highestPoints[0] || null,
      topVendor: topVendor[0] || null,
      topErrander: topErrander[0] || null,
      todaysRevenue: todaysVol[0]?.total || 0,
      yesterdaysRevenue: yesterdaysVol[0]?.total || 0,
    };
  }

  async fundWalletByAdmin(userId: string, amount: number, description?: string): Promise<{ wallet: WalletDocument, transaction: TransactionDocument }> {
    const user = await this.userModel.findById(userId);
    if (!user) throw new NotFoundException('User not found');

    // Make sure wallet exists
    const wallet = await this.getOrCreateWallet(userId);

    // Create a new transaction for the credit
    const transaction = await this.transactionModel.create({
      wallet: wallet._id,
      amount,
      type: TransactionType.CREDIT,
      status: TransactionStatus.COMPLETED,
      description: description || 'Funded by Admin',
      reference: `admin_fund_${uuidv4()}`,
    });

    // Update wallet balance safely
    const updatedWallet = await this.walletModel.findByIdAndUpdate(
      wallet._id,
      { $inc: { balance: amount, totalEarned: amount } },
      { new: true }
    );

    // Send email notification to user
    if (user.email) {
      await this.emailService.sendWalletFundingSuccess(
        user.email,
        amount,
        description || 'Funded by Admin'
      );
    }

    return { wallet: updatedWallet as WalletDocument, transaction };
  }
}
