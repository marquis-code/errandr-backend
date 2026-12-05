import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { WalletsService } from '../wallets/wallets.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../realtime/realtime.service';
import { PaystackService } from '../payments/paystack.service';
import { ConsultationPayment } from './schemas/consultation-payment.schema';
import { JitsiService } from './jitsi.service';
import { ConsultationOffering, ConsultationOfferingDocument } from './schemas/consultation-offering.schema';
import { PharmacyConversation } from '../pharmacy-chat/schemas/pharmacy-conversation.schema';

/**
 * Paid pharmacist consultations.
 *
 * Time is the product: a pharmacy sets what fifteen minutes of its pharmacist costs, and a student buys that block. The money moves before
 * the conversation starts — a pharmacist's time is the scarce thing here — and the thread carries its own expiry so both sides know what
 * was paid for.
 */
@Injectable()
export class ConsultationsService {
  private readonly logger = new Logger(ConsultationsService.name);

  constructor(
    @InjectModel(ConsultationOffering.name)
    private readonly offeringModel: Model<ConsultationOfferingDocument>,
    @InjectModel(PharmacyConversation.name)
    private readonly conversationModel: Model<any>,
    @InjectModel('Vendor') private readonly vendorModel: Model<any>,
    @InjectModel('User') private readonly userModel: Model<any>,
    @InjectModel('SystemSetting') private readonly settingModel: Model<any>,
    @InjectModel(ConsultationPayment.name) private readonly paymentModel: Model<any>,
    private readonly paystack: PaystackService,
    private readonly jitsi: JitsiService,
    private readonly walletsService: WalletsService,
    private readonly notificationsService: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

  /**
   * What a consultation costs the customer.
   *
   * The pharmacist sets their price; the platform adds a flat service fee on top, the way every other checkout on Erranders does. Taking the fee out of the
   * pharmacist's price would silently cut their earnings, so it is added, shown, and recorded separately.
   */
  private async chargesFor(price: number) {
    const settings = await this.settingModel.findOne({ key: 'custom_errand' }).lean().exec();
    const value: any = (settings as any)?.value || {};
    const feeType = value.consultationServiceFeeType === 'percentage' ? 'percentage' : 'flat';
    const feeValue = Math.max(0, Number(value.consultationServiceFee ?? 150));
    // Flat: the same naira on every consultation. Percentage: a share of the pharmacist's price, rounded to whole naira.
    // Free means free: a ₦0 consultation must not be charged a ₦150 platform fee.
    const serviceFee = price <= 0
      ? 0
      : feeType === 'percentage'
        ? Math.round((price * Math.min(100, feeValue)) / 100)
        : feeValue;
    const commissionPct = Math.max(0, Math.min(100, Number(value.consultationCommissionPercentage ?? 15)));

    const platformFee = Math.round((price * commissionPct) / 100);
    const vendorPayout = Math.max(0, price - platformFee);
    const total = price + serviceFee;

    return { price, serviceFee, total, platformFee, vendorPayout, feeType, feeValue };
  }

  /** Public: the fee that will be added to a consultation at checkout. */
  async fees() {
    const charges = await this.chargesFor(0);
    // The client needs the rule, not one number: a percentage fee differs per offering.
    return { type: charges.feeType, value: charges.feeValue, serviceFee: charges.serviceFee };
  }

  private async vendorOf(ownerId: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id storeName owner').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');
    return vendor as any;
  }

  async listForVendor(ownerId: string) {
    const vendor = await this.vendorOf(ownerId);
    return this.offeringModel.find({ vendor: vendor._id }).sort({ sortOrder: 1, createdAt: 1 }).lean().exec();
  }

  async listForVendorPublic(vendorId: string) {
    return this.offeringModel
      .find({ vendor: new Types.ObjectId(vendorId), isActive: true })
      .sort({ sortOrder: 1, price: 1 })
      .lean()
      .exec();
  }

  async create(ownerId: string, dto: any) {
    const vendor = await this.vendorOf(ownerId);
    const title = String(dto?.title || '').trim();
    if (title.length < 3) throw new BadRequestException('Give the consultation a name');

    const durationMinutes = Number(dto?.durationMinutes);
    if (!Number.isFinite(durationMinutes) || durationMinutes < 5 || durationMinutes > 240) {
      throw new BadRequestException('A consultation lasts between 5 and 240 minutes');
    }

    const price = Number(dto?.price);
    if (!Number.isFinite(price) || price < 0) throw new BadRequestException('Price cannot be negative');

    return this.offeringModel.create({
      vendor: vendor._id,
      title,
      description: String(dto?.description || '').trim(),
      durationMinutes,
      price,
      mode: ['chat', 'call', 'in_person'].includes(dto?.mode) ? dto.mode : 'chat',
      isActive: dto?.isActive !== false,
      sortOrder: Number(dto?.sortOrder) || 0,
    });
  }

  async update(ownerId: string, id: string, dto: any) {
    const vendor = await this.vendorOf(ownerId);
    const offering = await this.offeringModel.findOne({ _id: id, vendor: (vendor as any)._id });
    if (!offering) throw new NotFoundException('Consultation not found');

    if (dto.title !== undefined) offering.title = String(dto.title).trim();
    if (dto.description !== undefined) offering.description = String(dto.description).trim();
    if (dto.durationMinutes !== undefined) {
      const minutes = Number(dto.durationMinutes);
      if (!Number.isFinite(minutes) || minutes < 5 || minutes > 240) {
        throw new BadRequestException('A consultation lasts between 5 and 240 minutes');
      }
      offering.durationMinutes = minutes;
    }
    if (dto.price !== undefined) {
      const price = Number(dto.price);
      if (!Number.isFinite(price) || price < 0) throw new BadRequestException('Price cannot be negative');
      offering.price = price;
    }
    if (dto.mode !== undefined && ['chat', 'call', 'in_person'].includes(dto.mode)) offering.mode = dto.mode;
    if (dto.isActive !== undefined) offering.isActive = Boolean(dto.isActive);

    await offering.save();
    return offering;
  }

  async remove(ownerId: string, id: string) {
    const vendor = await this.vendorOf(ownerId);
    const result = await this.offeringModel.deleteOne({ _id: id, vendor: (vendor as any)._id });
    if (!result.deletedCount) throw new NotFoundException('Consultation not found');
    return { ok: true };
  }

  /**
   * Buy a block of a pharmacist's time.
   *
   * The wallet is debited before the thread exists, so a consultation cannot be opened on credit. Free offerings still create the thread
   * with amount 0 — a pharmacy that uses consulting as a service should not be forced to charge.
   */
  private async conversationForVendor(ownerId: string, conversationId: string) {
    const vendor = await this.vendorOf(ownerId);
    const conversation = await this.conversationModel.findOne({ _id: conversationId, vendor: (vendor as any)._id });
    if (!conversation) throw new NotFoundException('Consultation not found');
    return conversation;
  }

  /** The pharmacist opens the session — this is the timestamp that proves the call or visit happened. */
  async start(ownerId: string, conversationId: string) {
    const conversation: any = await this.conversationForVendor(ownerId, conversationId);
    if (!conversation.consultation) throw new BadRequestException('This thread is not a consultation');
    if (['completed', 'no_show', 'refunded'].includes(conversation.consultation.status)) {
      throw new BadRequestException('This consultation is already closed');
    }
    if (conversation.consultation.status === 'in_progress') return conversation;

    conversation.consultation.status = 'in_progress';
    conversation.consultation.startedAt = new Date();
    await conversation.save();
    return conversation;
  }

  /** Closing the session is what marks the time as delivered. */
  async complete(ownerId: string, conversationId: string) {
    const conversation: any = await this.conversationForVendor(ownerId, conversationId);
    if (!conversation.consultation) throw new BadRequestException('This thread is not a consultation');
    conversation.consultation.status = 'completed';
    conversation.consultation.completedAt = new Date();
    if (!conversation.consultation.startedAt) conversation.consultation.startedAt = new Date();
    conversation.status = 'closed';
    await conversation.save();
    return conversation;
  }

  /** In person: the student shows the code, the pharmacy records the arrival. */
  async checkIn(customerId: string, conversationId: string, code: string) {
    const conversation: any = await this.conversationModel.findOne({ _id: conversationId, customer: new Types.ObjectId(customerId) });
    if (!conversation) throw new NotFoundException('Consultation not found');
    if (!conversation.consultation) throw new BadRequestException('This thread is not a consultation');
    if (conversation.consultation.mode !== 'in_person') throw new BadRequestException('Only in-person consultations are checked in');
    if (String(conversation.consultation.checkInCode) !== String(code || '').trim()) {
      throw new BadRequestException('That check-in code does not match');
    }
    conversation.consultation.checkedInAt = new Date();
    if (conversation.consultation.status === 'paid') conversation.consultation.status = 'in_progress';
    if (!conversation.consultation.startedAt) conversation.consultation.startedAt = new Date();
    await conversation.save();
    return conversation;
  }

  /**
   * A link into the video room for whoever is in this consultation.
   *
   * The pharmacist is a moderator, the student a participant. With JaaS configured the token is issued here and cannot be forged client-side; without it the
   * stored public room is returned so the feature still works.
   */
  async joinUrl(userId: string, role: string, conversationId: string) {
    const conversation: any = await this.conversationModel.findById(conversationId).lean().exec();
    if (!conversation) throw new NotFoundException('Consultation not found');
    if (!conversation.consultation?.videoRoom) throw new BadRequestException('This consultation has no video room');

    const vendor = await this.vendorModel.findById(conversation.vendor).select('owner').lean().exec();
    const isPharmacist = ['vendor', 'admin', 'super_admin'].includes(String(role).toLowerCase());
    const isCustomer = String(conversation.customer) === String(userId);
    const isOwner = vendor && String((vendor as any).owner) === String(userId);

    if (isPharmacist && !isOwner) throw new ForbiddenException('This consultation belongs to another store');
    if (!isPharmacist && !isCustomer) throw new ForbiddenException('This consultation is not yours');

    const participant = isPharmacist && isOwner ? (vendor as any)?.owner : conversation.customer;
    const user = await this.userModel.findById(participant).select('firstName lastName email').lean().exec();
    const name = `${(user as any)?.firstName || 'Guest'} ${(user as any)?.lastName || ''}`.trim();

    const signed = this.jitsi.joinUrl(conversation.consultation.videoRoom, {
      id: String(participant),
      name,
      email: (user as any)?.email || '',
      moderator: Boolean(isPharmacist && isOwner),
    });

    return {
      url: signed || conversation.consultation.videoLink,
      secured: Boolean(signed),
    };
  }

  /**
   * Card payment for a consultation.
   *
   * A student without a wallet balance is not a student without money. The intent is written before Paystack is called, verified against our own reference,
   * then credited to the wallet and spent through the same book() path — so the session, the split and the pharmacy payout are identical to a wallet payment
   * and there is only one place that can create a paid session.
   */
  async startCardPayment(customerId: string, offeringId: string, scheduledAtInput?: string, callbackBase?: string) {
    const offering = await this.offeringModel.findById(offeringId).lean().exec();
    if (!offering || !offering.isActive) throw new NotFoundException('This consultation is not available');

    const vendor = await this.vendorModel.findById((offering as any).vendor).select('_id owner').lean().exec();
    if (!vendor) throw new NotFoundException('Pharmacy not found');
    if (String((vendor as any).owner) === String(customerId)) throw new BadRequestException('You cannot book your own consultation');

    const price = Number((offering as any).price) || 0;
    const charges = await this.chargesFor(price);
    if (charges.total <= 0) return this.book(customerId, offeringId, scheduledAtInput);

    const customer = await this.userModel.findById(customerId).select('email').lean().exec();
    const email = String((customer as any)?.email || '');
    if (!email) throw new BadRequestException('Add an email to your account to pay by card');

    const reference = `consult_${String((offering as any)._id)}_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
    await this.paymentModel.create({
      customer: new Types.ObjectId(customerId),
      vendor: (vendor as any)._id,
      offering: (offering as any)._id,
      amount: charges.total,
      reference,
      status: 'pending',
      scheduledAt: scheduledAtInput ? new Date(scheduledAtInput) : null,
    });

    const init: any = await this.paystack.initializeTransaction({
      amount: charges.total,
      email,
      reference,
      callback_url: `${callbackBase || process.env.APP_URL || 'https://erranders.org'}/pharmacy/consultation/complete?reference=${reference}`,
      metadata: { kind: 'pharmacist_consultation', offeringId: String((offering as any)._id) },
    });

    return {
      reference,
      amount: charges.total,
      price,
      serviceFee: charges.serviceFee,
      authorizationUrl: init?.data?.authorization_url || init?.authorization_url,
    };
  }

  async verifyCardPayment(customerId: string, reference: string) {
    const record = await this.paymentModel.findOne({ reference }).exec();
    if (!record) throw new NotFoundException('Payment not found');
    if (String(record.customer) !== String(customerId)) throw new ForbiddenException('This payment is not yours');

    if (record.status === 'paid' && record.conversation) {
      const existing = await this.conversationModel.findById(record.conversation).lean().exec();
      if (existing) return existing;
    }

    const verification: any = await this.paystack.verifyTransaction(reference);
    const data = verification?.data || verification;
    const paid = String(data?.status || '').toLowerCase() === 'success';
    const paidAmount = Number(data?.amount || 0) / 100;

    if (!paid || paidAmount + 0.01 < Number(record.amount)) {
      record.status = 'failed';
      record.failureReason = paid ? 'Amount mismatch' : String(data?.gateway_response || 'Payment not successful');
      await record.save();
      throw new BadRequestException('That payment was not successful, so no consultation was started.');
    }

    // Verified money becomes wallet money, then the normal booking path spends it.
    await this.walletsService.creditWallet(
      customerId,
      Number(record.amount),
      'Card payment — pharmacist consultation',
      undefined,
      reference,
      'credit',
    );

    const conversation: any = await this.book(
      customerId,
      String(record.offering),
      record.scheduledAt ? new Date(record.scheduledAt).toISOString() : undefined,
    );

    record.status = 'paid';
    record.conversation = conversation._id;
    await record.save();

    return conversation;
  }

  async book(customerId: string, offeringId: string, scheduledAtInput?: string) {
    const offering = await this.offeringModel.findById(offeringId).lean().exec();
    if (!offering || !offering.isActive) throw new NotFoundException('This consultation is not available');

    const vendor = await this.vendorModel.findById((offering as any).vendor).select('_id owner storeName').lean().exec();
    if (!vendor) throw new NotFoundException('Pharmacy not found');
    if (String((vendor as any).owner) === String(customerId)) {
      throw new BadRequestException('You cannot book your own consultation');
    }

    const price = Number((offering as any).price) || 0;
    const charges = await this.chargesFor(price);
    const amount = price;

    if (charges.total > 0) {
      try {
        await this.walletsService.debitWallet(
          customerId,
          charges.total,
          `Pharmacist consultation — ${(offering as any).title}${charges.serviceFee > 0 ? ` (incl. ₦${charges.serviceFee.toLocaleString()} service fee)` : ''}`,
          'payment',
        );
      } catch (error: any) {
        if (String(error?.message || '').toLowerCase().includes('insufficient')) {
          /*
           * A structured answer, not a sentence.
           *
           * The client needs to know this is a funding problem rather than a failure, and how much to charge, so it can offer the card instead of a dead end.
           * Only an empty wallet produces this; the pharmacy still gets paid the same either way.
           */
          throw new BadRequestException({
            code: 'insufficient_funds',
            amount: charges.total,
            serviceFee: charges.serviceFee,
            message: 'Your wallet does not cover this consultation. You can still pay by card.',
          } as any);
        }
        throw error;
      }
    }

    const now = new Date();
    const mode = ((offering as any).mode || 'chat') as 'chat' | 'call' | 'video' | 'in_person';

    /*
     * A call or an in-person visit happens at a time, in a place. A chat does not.
     *
     * Tracking is not the same as charging: the fee is taken at booking for all three, but a scheduled consultation carries a time, a status and — for
     * in-person — a four-digit check-in code the student shows at the counter, which is how the pharmacy records that the person actually arrived.
     */
    let scheduledAt: Date | null = null;
    if (mode !== 'chat') {
      const parsed = scheduledAtInput ? new Date(scheduledAtInput) : null;
      if (!parsed || Number.isNaN(parsed.getTime())) {
        throw new BadRequestException('Choose a date and time for a call or in-person consultation');
      }
      const horizon = new Date(now.getTime() + 14 * 24 * 60 * 60 * 1000);
      if (parsed.getTime() < now.getTime() - 5 * 60 * 1000 || parsed.getTime() > horizon.getTime()) {
        throw new BadRequestException('Pick a time between now and two weeks ahead');
      }
      scheduledAt = parsed;
    }

    const checkInCode = mode === 'in_person' ? String(Math.floor(1000 + Math.random() * 9000)) : '';
    // A video consultation gets a room on the configured Jitsi host. The link is the room; there is nothing to provision and no key to hold.
    const jitsiDomain = process.env.JITSI_DOMAIN || 'meet.jit.si';
    const videoRoom = mode === 'video' ? `ErrandersConsult-${String((offering as any)._id)}-${Date.now().toString(36)}` : '';
    const expiresAt = new Date(now.getTime() + Number((offering as any).durationMinutes) * 60 * 1000);

    /*
     * The fee is split like every other payment on the platform.
     *
     * The pharmacist's time is what the student bought, so most of the money is theirs; the platform keeps a commission set in admin settings. Without
     * this the debit simply sat in the customer's wallet history and the pharmacy was never paid for the consultation it delivered.
     */
    let platformFee = 0;
    let vendorPayout = 0;
    if (price > 0) {
      platformFee = charges.platformFee;
      vendorPayout = charges.vendorPayout;

      if (vendorPayout > 0) {
        await this.walletsService
          .creditWallet(
            String((vendor as any).owner),
            vendorPayout,
            `Consultation earnings — ${(offering as any).title}`,
            undefined,
            `consultation_${String((offering as any)._id)}`,
            'credit',
          )
          .catch((error: any) =>
            this.logger.warn(`Consultation payout failed for ${(vendor as any)._id}: ${error?.message || error}`),
          );
      }
    }

    const conversation = await this.conversationModel.create({
      customer: new Types.ObjectId(customerId),
      vendor: (vendor as any)._id,
      subject: `Consultation · ${(offering as any).title}`,
      status: 'open',
      lastMessageAt: now,
      consultation: {
        offeringId: (offering as any)._id,
        title: (offering as any).title,
        minutes: Number((offering as any).durationMinutes),
        amount,
        paidAt: now,
        expiresAt,
        mode,
        scheduledAt,
        status: 'paid',
        checkInCode,
        videoRoom,
        videoLink: videoRoom ? `https://${jitsiDomain}/${videoRoom}` : '',
        platformFee,
        vendorPayout,
        serviceFee: charges.serviceFee,
        total: charges.total,
      },
      messages: [
        {
          sender: 'bot',
          senderName: 'Errander',
          body: mode === 'chat'
            ? (amount > 0
              ? `Paid consultation started: ${(offering as any).title} · ${(offering as any).durationMinutes} minutes. A pharmacist has been notified and the window closes at ${expiresAt.toLocaleTimeString()}.`
              : `Consultation started: ${(offering as any).title} · ${(offering as any).durationMinutes} minutes.`)
            : `${mode === 'call' ? 'Call' : mode === 'video' ? 'Video consultation' : 'In-person visit'} booked: ${(offering as any).title} · ${(offering as any).durationMinutes} minutes on ${scheduledAt!.toLocaleString()}.${checkInCode ? ` Check-in code: ${checkInCode}.` : ''}`,
          at: now,
        },
      ],
    });

    await this.notificationsService
      .sendNotification(String((vendor as any).owner), {
        title: 'Paid consultation booked',
        message: `${(offering as any).title} · ${(offering as any).durationMinutes} minutes${amount > 0 ? ` · ₦${amount.toLocaleString()} paid` : ''}. Reply in the Pharmacy tab.`,
        type: 'pharmacy_consultation',
        data: { conversationId: String(conversation._id) },
      } as any)
      .catch(() => undefined);

    this.realtime.emitToUser(String((vendor as any).owner), 'pharmacy:thread', {
      conversationId: String(conversation._id),
      subject: conversation.subject,
      message: 'Paid consultation booked',
      createdAt: now,
    });

    return conversation;
  }
}
