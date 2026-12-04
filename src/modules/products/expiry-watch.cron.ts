import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model } from 'mongoose';
import { Product } from './schemas/product.schema';
import { Vendor } from '../vendors/schemas/vendor.schema';
import { NotificationsService } from '../notifications/notifications.service';

/**
 * Expiry watchdog.
 *
 * A pharmacy discovers an expiring medicine today only when a customer tries to buy it, and the sale is refused at
 * checkout. Once a day this scans pharmacy stock and tells the store, a month ahead, what is about to expire — the same
 * conversation a superintendent pharmacist has with their shelves.
 */
@Injectable()
export class ExpiryWatchCron {
  private readonly logger = new Logger(ExpiryWatchCron.name);
  private running = false;

  private static readonly WINDOW_DAYS = 30;
  private static readonly QUIET_DAYS = 7;

  constructor(
    @InjectModel(Product.name) private readonly productModel: Model<Product>,
    @InjectModel(Vendor.name) private readonly vendorModel: Model<Vendor>,
    private readonly notificationsService: NotificationsService,
  ) {}

  @Cron(CronExpression.EVERY_DAY_AT_7AM)
  async warnExpiringStock() {
    if (this.running) return;
    this.running = true;

    try {
      const now = new Date();
      const horizon = new Date(now.getTime() + ExpiryWatchCron.WINDOW_DAYS * 86_400_000);
      const quietSince = new Date(now.getTime() - ExpiryWatchCron.QUIET_DAYS * 86_400_000);

      const pharmacyVendors = await this.vendorModel
        .find({
          $or: [{ category: 'pharmacy' }, { vendorType: 'pharmacy' }],
          status: 'approved',
        })
        .select('_id storeName owner')
        .lean();

      if (!pharmacyVendors.length) return;

      for (const vendor of pharmacyVendors) {
        const expiring = await this.productModel
          .find({
            vendorId: (vendor as any)._id,
            expiryDate: { $ne: null, $lte: horizon },
            $or: [{ expiryNotifiedAt: { $exists: false } }, { expiryNotifiedAt: { $lt: quietSince } }],
          })
          .select('name expiryDate price')
          .sort({ expiryDate: 1 })
          .limit(30)
          .lean();

        if (!expiring.length) continue;

        const expired = expiring.filter((p: any) => new Date(p.expiryDate) < now);
        const soon = expiring.filter((p: any) => new Date(p.expiryDate) >= now);

        const lines = [
          ...expired.map((p: any) => `• ${p.name} — expired ${new Date(p.expiryDate).toLocaleDateString()}`),
          ...soon.map((p: any) => `• ${p.name} — expires ${new Date(p.expiryDate).toLocaleDateString()}`),
        ].slice(0, 15);

        const summary = [
          `*${(vendor as any).storeName}: stock to check*`,
          '',
          expired.length ? `${expired.length} item(s) already expired and cannot be dispensed.` : '',
          soon.length ? `${soon.length} item(s) expire within ${ExpiryWatchCron.WINDOW_DAYS} days.` : '',
          '',
          ...lines,
        ].filter(Boolean).join('\n');

        await this.notificationsService.sendNotification(String((vendor as any).owner), {
          title: 'Stock expiring soon',
          body: expired.length
            ? `${expired.length} expired and ${soon.length} expiring within ${ExpiryWatchCron.WINDOW_DAYS} days. Check your stock.`
            : `${soon.length} item(s) expire within ${ExpiryWatchCron.WINDOW_DAYS} days.`,
          type: 'PHARMACY_EXPIRY',
          data: { vendorId: String((vendor as any)._id), expired: expired.length, soon: soon.length },
        }).catch(() => null);

        try {
          const owner: any = await this.vendorModel.db.collection('users').findOne(
            { _id: (vendor as any).owner },
            { projection: { whatsappNumber: 1, phone: 1, firstName: 1 } },
          );
          const phone = owner?.whatsappNumber || owner?.phone;
          if (phone) {
            await this.notificationsService.sendWhatsApp(phone, summary, { isPriority: false });
          }
        } catch (e: any) {
          this.logger.warn(`Expiry WhatsApp failed for ${(vendor as any).storeName}: ${e?.message || e}`);
        }

        await this.productModel.updateMany(
          { _id: { $in: expiring.map((p: any) => p._id) } },
          { $set: { expiryNotifiedAt: now } } as any,
        );

        this.logger.log(`${(vendor as any).storeName}: warned about ${expiring.length} expiring item(s)`);
      }
    } catch (e: any) {
      this.logger.error(`Expiry watchdog failed: ${e?.message || e}`);
    } finally {
      this.running = false;
    }
  }
}
