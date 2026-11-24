import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Order, OrderStatus, PaymentStatus } from './schemas/order.schema';
import { WalletsService } from '../wallets/wallets.service';

/**
 * Closing errands nobody is doing.
 *
 * A rider's day is a list of jobs; an errand raised yesterday and never paid for, or accepted by nobody, is not one of
 * them. After a day these are cancelled so the list reflects today.
 *
 * The lines that must never be crossed:
 *   - an order already picked up is out of scope entirely: someone is physically carrying it
 *   - a paid order is refunded through the wallet before it is cancelled, so money is never stranded
 */
@Injectable()
export class OrdersExpiryCron {
  private readonly logger = new Logger(OrdersExpiryCron.name);
  private running = false;

  private static readonly MAX_AGE_MS = 24 * 60 * 60 * 1000;

  constructor(
    @InjectModel(Order.name) private readonly orderModel: Model<Order>,
    private readonly walletsService: WalletsService,
  ) {}

  @Cron(CronExpression.EVERY_HOUR)
  async expireStaleOrders() {
    if (this.running) return;
    this.running = true;

    try {
      const cutoff = new Date(Date.now() - OrdersExpiryCron.MAX_AGE_MS);

      // Unpaid, or paid but never accepted by a rider. Anything in a rider's hands is deliberately absent.
      const candidates = await this.orderModel
        .find({
          createdAt: { $lt: cutoff },
          status: { $in: [OrderStatus.PENDING, OrderStatus.AWAITING_PAYMENT, OrderStatus.CONFIRMED, OrderStatus.NEGOTIATING] },
          errander: { $in: [null, undefined] },
          isBarter: { $ne: true },
        })
        .limit(200);

      if (!candidates.length) return;

      let cancelled = 0;
      let refunded = 0;

      for (const order of candidates) {
        try {
          if (order.paymentStatus === PaymentStatus.PAID) {
            await this.walletsService.creditWallet(
              order.customer.toString(),
              order.total,
              `Refund for expired errand #${order.orderNumber}`,
              order._id.toString(),
            );
            order.paymentStatus = PaymentStatus.REFUNDED;
            refunded++;
          }

          order.status = OrderStatus.CANCELLED;
          order.cancelReason = 'Expired: no rider collected it within 24 hours';
          order.statusHistory.push({
            status: OrderStatus.CANCELLED,
            timestamp: new Date(),
            note: 'Expired automatically after 24 hours without a rider',
          } as any);

          await order.save();
          cancelled++;
        } catch (e: any) {
          this.logger.error(`Could not expire ${order.orderNumber}: ${e?.message || e}`);
        }
      }

      if (cancelled) this.logger.log(`Expired ${cancelled} stale errand(s); refunded ${refunded}`);
    } finally {
      this.running = false;
    }
  }
}
