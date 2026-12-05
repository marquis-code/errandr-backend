import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { WalletsService } from '../wallets/wallets.service';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * A consultation nobody answered is refunded.
 *
 * Charging for a pharmacist's time is only honest if the time was given. When the window closes and no pharmacist has written a word, the money goes
 * back to the student — once, recorded on the thread, with the pharmacy told.
 */
@Injectable()
export class ConsultationsRefundCron {
  private readonly logger = new Logger(ConsultationsRefundCron.name);

  constructor(
    @InjectModel('PharmacyConversation') private readonly conversationModel: Model<any>,
    @InjectModel('Vendor') private readonly vendorModel: Model<any>,
    private readonly wallets: WalletsService,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_30_MINUTES)
  async refundUnanswered(): Promise<void> {
    try {
      const now = new Date();

      const candidates = await this.conversationModel
        .find({
          'consultation.paidAt': { $ne: null },
          'consultation.amount': { $gt: 0 },
          'consultation.expiresAt': { $lt: now },
          'consultation.refundedAt': null,
          status: { $ne: 'closed' },
        })
        .limit(100)
        .lean()
        .exec();

      for (const conversation of candidates) {
        const c = conversation.consultation;
        const paidAt = new Date(c.paidAt).getTime();

        /*
         * A call or a visit is judged by whether the session ever started, not by whether anyone typed. If the scheduled time passed by two hours and
         * the pharmacist never opened the session, the slot was missed and the fee goes back.
         */
        if (c.mode && c.mode !== 'chat') {
          const scheduled = c.scheduledAt ? new Date(c.scheduledAt).getTime() : 0;
          const neverStarted = !c.startedAt;
          const slotMissed = scheduled && Date.now() > scheduled + 2 * 60 * 60 * 1000;
          if (!neverStarted || !slotMissed) continue;
          c.status = 'no_show';
        } else {
          const answered = (conversation.messages || []).some(
            (m: any) => m.sender === 'pharmacist' && new Date(m.at || 0).getTime() >= paidAt,
          );
          if (answered) continue;
        }

        const amount = Number(conversation.consultation.amount) || 0;
        try {
          await this.wallets.creditWallet(
            String(conversation.customer),
            amount,
            `Refund — unanswered consultation: ${conversation.consultation.title || conversation.subject}`,
            undefined,
            `consultation_refund_${String(conversation._id)}`,
            'refund',
          );
        } catch (error: any) {
          this.logger.warn(`Refund failed for ${conversation._id}: ${error?.message || error}`);
          continue;
        }

        conversation.messages.push({
          sender: 'bot',
          senderName: 'Errander',
          body: conversation.consultation.mode && conversation.consultation.mode !== 'chat'
            ? `The scheduled ${conversation.consultation.mode === 'call' ? 'call' : 'visit'} was never opened by the pharmacy, so ₦${amount.toLocaleString()} has been refunded to your wallet.`
            : `No pharmacist replied within the ${conversation.consultation.minutes}-minute window, so ₦${amount.toLocaleString()} has been refunded to your wallet.`,
          at: now,
        });
        conversation.consultation.refundedAt = now;
        conversation.consultation.refundAmount = amount;
        conversation.status = 'closed';
        conversation.lastMessageAt = now;
        await this.conversationModel.updateOne({ _id: conversation._id }, { $set: conversation }).exec();

        await this.notifications
          .sendNotification(String(conversation.customer), {
            title: 'Consultation refunded',
            message: `No pharmacist replied in time. ₦${amount.toLocaleString()} is back in your wallet.`,
            type: 'pharmacy_refund',
            data: { conversationId: String(conversation._id) },
          } as any)
          .catch(() => undefined);

        const vendor = await this.vendorModel.findById(conversation.vendor).select('owner').lean().exec();
        if (vendor) {
          await this.notifications
            .sendNotification(String((vendor as any).owner), {
              title: 'Consultation refunded',
              message: `A paid consultation expired without a reply and was refunded to the customer.`,
              type: 'pharmacy_refund',
              data: { conversationId: String(conversation._id) },
            } as any)
            .catch(() => undefined);
        }

        this.logger.log(`Refunded unanswered consultation ${conversation._id} (₦${amount})`);
      }
    } catch (error: any) {
      this.logger.warn(`Consultation refund sweep failed: ${error?.message || error}`);
    }
  }
}
