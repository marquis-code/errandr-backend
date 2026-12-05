import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { WalletsService } from '../wallets/wallets.service';
import { NotificationsService } from '../notifications/notifications.service';
import { RealtimeService } from '../realtime/realtime.service';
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
    private readonly walletsService: WalletsService,
    private readonly notificationsService: NotificationsService,
    private readonly realtime: RealtimeService,
  ) {}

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
  async book(customerId: string, offeringId: string) {
    const offering = await this.offeringModel.findById(offeringId).lean().exec();
    if (!offering || !offering.isActive) throw new NotFoundException('This consultation is not available');

    const vendor = await this.vendorModel.findById((offering as any).vendor).select('_id owner storeName').lean().exec();
    if (!vendor) throw new NotFoundException('Pharmacy not found');
    if (String((vendor as any).owner) === String(customerId)) {
      throw new BadRequestException('You cannot book your own consultation');
    }

    const amount = Number((offering as any).price) || 0;
    if (amount > 0) {
      try {
        await this.walletsService.debitWallet(
          customerId,
          amount,
          `Pharmacist consultation — ${(offering as any).title}`,
          'payment',
        );
      } catch (error: any) {
        if (String(error?.message || '').toLowerCase().includes('insufficient')) {
          throw new BadRequestException(
            'Your wallet does not cover this consultation. Top up, or message the pharmacy with a free question.',
          );
        }
        throw error;
      }
    }

    const now = new Date();
    const expiresAt = new Date(now.getTime() + Number((offering as any).durationMinutes) * 60 * 1000);

    /*
     * The fee is split like every other payment on the platform.
     *
     * The pharmacist's time is what the student bought, so most of the money is theirs; the platform keeps a commission set in admin settings. Without
     * this the debit simply sat in the customer's wallet history and the pharmacy was never paid for the consultation it delivered.
     */
    let platformFee = 0;
    let vendorPayout = 0;
    if (amount > 0) {
      const settings = await this.settingModel.findOne({ key: 'custom_errand' }).lean().exec();
      const pct = Math.max(0, Math.min(100, Number((settings as any)?.value?.consultationCommissionPercentage ?? 15)));
      platformFee = Math.round((amount * pct) / 100);
      vendorPayout = Math.max(0, amount - platformFee);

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
        platformFee,
        vendorPayout,
      },
      messages: [
        {
          sender: 'bot',
          senderName: 'Errander',
          body: amount > 0
            ? `Paid consultation started: ${(offering as any).title} · ${(offering as any).durationMinutes} minutes. A pharmacist has been notified and the window closes at ${expiresAt.toLocaleTimeString()}.`
            : `Consultation started: ${(offering as any).title} · ${(offering as any).durationMinutes} minutes. A pharmacist has been notified.`,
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
