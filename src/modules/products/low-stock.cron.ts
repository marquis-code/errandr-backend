import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * The shelf tells you before a customer does.
 *
 * Any product with a threshold set, at or below that count, triggers one message a day per pharmacy — not one per product, and not one every hour. The
 * pharmacy gets a list it can act on in a single ordering session.
 */
@Injectable()
export class LowStockCron {
  private readonly logger = new Logger(LowStockCron.name);

  constructor(
    @InjectModel('Product') private readonly productModel: Model<any>,
    @InjectModel('Vendor') private readonly vendorModel: Model<any>,
    private readonly notifications: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_8AM)
  async warn(): Promise<void> {
    try {
      const pharmacyVendors = await this.vendorModel
        .find({ $or: [{ category: 'pharmacy' }, { vendorType: 'pharmacy' }] })
        .select('_id owner storeName phone')
        .lean()
        .exec();
      if (!pharmacyVendors.length) return;

      for (const vendor of pharmacyVendors) {
        const low = await this.productModel
          .find({
            vendor: (vendor as any)._id,
            lowStockThreshold: { $gt: 0 },
            stockUnits: { $gte: 0, $lte: 999999 },
            $expr: { $lte: ['$stockUnits', '$lowStockThreshold'] },
            $or: [
              { lowStockNotifiedAt: null },
              { lowStockNotifiedAt: { $lt: new Date(Date.now() - 20 * 60 * 60 * 1000) } },
            ],
          })
          .select('name stockUnits lowStockThreshold')
          .limit(40)
          .lean()
          .exec();

        if (!low.length) continue;

        const lines = low
          .map((p: any) => `• ${p.name}: ${p.stockUnits} left (alert at ${p.lowStockThreshold})`)
          .join('\n');

        const ownerId = String((vendor as any).owner);
        await this.notifications
          .sendNotification(ownerId, {
            title: `${low.length} medicine${low.length === 1 ? '' : 's'} running low`,
            message: lines.slice(0, 300),
            type: 'low_stock',
            data: { count: low.length },
          } as any)
          .catch(() => undefined);

        const phone = String((vendor as any).phone || '');
        if (phone) {
          await this.notifications
            .sendWhatsApp(phone, `🤖 *Erranders*\n\nRunning low at ${(vendor as any).storeName}:\n\n${lines}\n\nRestock before a student asks.`)
            .catch(() => undefined);
        }

        await this.productModel
          .updateMany({ _id: { $in: low.map((p: any) => p._id) } }, { $set: { lowStockNotifiedAt: new Date() } })
          .catch(() => undefined);

        this.logger.log(`Low-stock alert for vendor ${(vendor as any)._id}: ${low.length} products`);
      }
    } catch (error: any) {
      this.logger.warn(`Low-stock sweep failed: ${error?.message || error}`);
    }
  }
}
