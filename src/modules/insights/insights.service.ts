import { ForbiddenException, Injectable, Logger } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { SearchLog } from './schemas/search-log.schema';

/**
 * The pharmacy's own numbers, in one place.
 *
 * Everything here answers a decision the pharmacy can make this week: what sells, what is out of stock, how fast we answer, what students asked for and did not
 * find, and what the platform actually took. A dashboard that only shows revenue cannot tell you why it moved.
 */
@Injectable()
export class InsightsService {
  private readonly logger = new Logger(InsightsService.name);

  constructor(
    @InjectModel('Vendor') private readonly vendorModel: Model<any>,
    @InjectModel('Product') private readonly productModel: Model<any>,
    @InjectModel('Order') private readonly orderModel: Model<any>,
    @InjectModel('PharmacyConversation') private readonly conversationModel: Model<any>,
    @InjectModel(SearchLog.name) private readonly searchLogModel: Model<any>,
  ) {}

  async logSearch(term: string, results: number, campus?: string) {
    const clean = String(term || '').trim().toLowerCase().slice(0, 80);
    if (clean.length < 2) return { ok: true };
    await this.searchLogModel.create({ term: clean, results: Number(results) || 0, campus: campus || '' }).catch(() => undefined);
    return { ok: true };
  }

  private median(values: number[]): number | null {
    if (!values.length) return null;
    const sorted = [...values].sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : Math.round((sorted[mid - 1] + sorted[mid]) / 2);
  }

  async vendorAnalytics(ownerId: string, days = 30) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id storeName').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');
    const vendorId = (vendor as any)._id;

    const from = new Date(Date.now() - Math.max(1, Math.min(365, days)) * 24 * 60 * 60 * 1000);

    const [orders, conversations, products] = await Promise.all([
      this.orderModel.find({ vendor: vendorId, createdAt: { $gte: from } }).lean().exec(),
      this.conversationModel.find({ vendor: vendorId, createdAt: { $gte: from } }).lean().exec(),
      this.productModel.find({ vendor: vendorId }).select('name stockUnits lowStockThreshold price').lean().exec(),
    ]);

    const paidOrders = orders.filter((o: any) => !['cancelled', 'awaiting_payment'].includes(String(o.status)));
    const revenue = paidOrders.reduce((sum: number, o: any) => sum + (Number(o.total) || 0), 0);
    const lineRevenue = paidOrders.reduce((sum: number, o: any) => sum + (Number(o.subtotal) || 0), 0);

    // What actually sold, by medicine.
    const productTotals = new Map<string, { name: string; units: number; revenue: number }>();
    paidOrders.forEach((order: any) => {
      const lines = order.items?.length ? order.items : (order.packs || []).flatMap((p: any) => p.items || []);
      lines.forEach((item: any) => {
        const key = String(item.product || item.productId || item.name);
        const entry = productTotals.get(key) || { name: String(item.name || 'Item'), units: 0, revenue: 0 };
        entry.units += Number(item.quantity) || 1;
        entry.revenue += Number(item.subtotal) || (Number(item.price) || 0) * (Number(item.quantity) || 1);
        productTotals.set(key, entry);
      });
    });

    const consultations = conversations.filter((c: any) => c.consultation?.paidAt);
    const consultationRevenue = consultations.reduce((sum: number, c: any) => sum + (Number(c.consultation?.price ?? c.consultation?.amount) || 0), 0);
    const platformFees = consultations.reduce((sum: number, c: any) => sum + (Number(c.consultation?.serviceFee) || 0) + (Number(c.consultation?.platformFee) || 0), 0);
    const vendorPayouts = consultations.reduce((sum: number, c: any) => sum + (Number(c.consultation?.vendorPayout) || 0), 0);

    // Answer speed: customer message → first pharmacist reply, median across threads.
    const replyMinutes: number[] = [];
    conversations.forEach((c: any) => {
      const messages = c.messages || [];
      for (let i = 0; i < messages.length; i += 1) {
        if (messages[i].sender !== 'customer') continue;
        const reply = messages.slice(i + 1).find((m: any) => m.sender === 'pharmacist');
        if (!reply) break;
        const delta = (new Date(reply.at).getTime() - new Date(messages[i].at).getTime()) / 60000;
        if (Number.isFinite(delta) && delta >= 0) replyMinutes.push(Math.round(delta));
        break;
      }
    });

    // Prescription review speed.
    const reviewMinutes: number[] = [];
    orders.forEach((o: any) => {
      const reviewedAt = o.pharmacistReview?.reviewedAt;
      if (!reviewedAt) return;
      const delta = (new Date(reviewedAt).getTime() - new Date(o.createdAt).getTime()) / 60000;
      if (Number.isFinite(delta) && delta >= 0) reviewMinutes.push(Math.round(delta));
    });

    const outOfStock = products.filter((p: any) => p.stockUnits !== null && p.stockUnits !== undefined && Number(p.stockUnits) <= 0);
    const lowStock = products.filter((p: any) => Number(p.lowStockThreshold) > 0 && Number(p.stockUnits) >= 0 && Number(p.stockUnits) <= Number(p.lowStockThreshold));

    const zeroSearches = await this.searchLogModel.aggregate([
      { $match: { results: 0, createdAt: { $gte: from } } },
      { $group: { _id: '$term', count: { $sum: 1 } } },
      { $sort: { count: -1 } },
      { $limit: 10 },
    ]);

    return {
      windowDays: days,
      orders: {
        count: paidOrders.length,
        revenue,
        itemsRevenue: lineRevenue,
        averageOrder: paidOrders.length ? Math.round(revenue / paidOrders.length) : 0,
        refunds: orders.filter((o: any) => String(o.paymentStatus || '').toLowerCase() === 'refunded').length,
      },
      consultations: {
        count: consultations.length,
        revenue: consultationRevenue,
        platformFees,
        payout: vendorPayouts,
      },
      speed: {
        medianFirstReplyMinutes: this.median(replyMinutes),
        medianPrescriptionReviewMinutes: this.median(reviewMinutes),
        unanswered: conversations.filter((c: any) => c.status === 'open').length,
      },
      stock: {
        outOfStock: outOfStock.map((p: any) => p.name).slice(0, 10),
        outOfStockCount: outOfStock.length,
        lowStock: lowStock.map((p: any) => ({ name: p.name, left: Number(p.stockUnits) })).slice(0, 10),
        lowStockCount: lowStock.length,
      },
      topProducts: [...productTotals.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 8),
      zeroResultSearches: zeroSearches.map((s: any) => ({ term: s._id, count: s.count })),
    };
  }
}
