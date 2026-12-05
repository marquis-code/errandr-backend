import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * A monthly medicine should not require remembering.
 *
 * Four weeks after a pharmacy order is delivered, the customer is asked once whether they need it again. This is the difference between
 * a marketplace and a pharmacy that knows you: an inhaler, an antihistamine or a contraceptive is a standing need, and the reason people
 * lapse is that nobody reminded them.
 *
 * One message per order, recorded on the order, so it never becomes a daily nag.
 */
@Injectable()
export class RefillReminderCron {
  private readonly logger = new Logger(RefillReminderCron.name);

  constructor(
    @InjectModel('Order') private readonly orderModel: Model<any>,
    @InjectModel('Vendor') private readonly vendorModel: Model<any>,
    @InjectModel('User') private readonly userModel: Model<any>,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_10AM)
  async remind(): Promise<void> {
    try {
      const pharmacyVendors = await this.vendorModel
        .find({ $or: [{ category: 'pharmacy' }, { vendorType: 'pharmacy' }] })
        .select('_id')
        .lean()
        .exec();

      if (!pharmacyVendors.length) return;
      const vendorIds = pharmacyVendors.map((v: any) => v._id);

      const windowStart = new Date(Date.now() - 45 * 24 * 60 * 60 * 1000);
      const windowEnd = new Date(Date.now() - 28 * 24 * 60 * 60 * 1000);

      const orders = await this.orderModel
        .find({
          vendor: { $in: vendorIds },
          status: 'delivered',
          createdAt: { $gte: windowStart, $lte: windowEnd },
          refillRemindedAt: null,
          isDiscreet: { $ne: true },
        })
        .limit(200)
        .lean()
        .exec();

      for (const order of orders) {
        const customerId = String(order.customer?._id || order.customer || '');
        if (!customerId) continue;

        const customer = await this.userModel.findById(customerId).select('phone whatsappNumber firstName').lean().exec();
        const phone = (customer as any)?.whatsappNumber || (customer as any)?.phone;

        if (phone) {
          await this.notifications
            .sendWhatsApp(
              phone,
              `🤖 *Erranders*\n\nIt is about four weeks since your last pharmacy order.\n\nIf you need it again, open the app and tap *Again* on that order — a pharmacist still checks every medicine.\n\nIf something has changed, reply here and a pharmacist will advise.`,
            )
            .catch(() => undefined);
        }

        await this.notifications
          .sendNotification(customerId, {
            title: 'Time to refill?',
            message: 'It has been about a month since your pharmacy order. Tap Again to repeat it — a pharmacist still reviews it.',
            type: 'pharmacy_refill',
            data: { orderId: String(order._id) },
          } as any)
          .catch(() => undefined);

        await this.orderModel.updateOne({ _id: order._id }, { $set: { refillRemindedAt: new Date() } }).exec();
      }

      if (orders.length) this.logger.log(`Refill nudges sent: ${orders.length}`);
    } catch (error: any) {
      this.logger.warn(`Refill reminder sweep failed: ${error?.message || error}`);
    }
  }
}
