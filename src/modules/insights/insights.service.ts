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

  /** The pharmacy's own lead time; it is the one input the platform cannot guess. */
  async setLeadTime(ownerId: string, days: number) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');
    const value = Math.max(1, Math.min(60, Number(days) || 7));
    await this.vendorModel.updateOne({ _id: (vendor as any)._id }, { $set: { reorderLeadDays: value } });
    return { reorderLeadDays: value };
  }

  /** Append-only shelf history, newest first. */
  async stockHistory(ownerId: string, days = 30, productId?: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const from = new Date(Date.now() - Math.max(1, Math.min(365, days)) * 24 * 60 * 60 * 1000);
    const filter: any = { vendor: (vendor as any)._id, createdAt: { $gte: from } };
    if (productId) filter.product = new Types.ObjectId(productId);

    const rows = await (this.orderModel.db as any)
      .collection('stockmovements')
      .find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();

    return rows.map((r: any) => ({
      id: String(r._id),
      product: r.productName || '',
      variant: r.variant || '',
      delta: Number(r.delta) || 0,
      before: r.before ?? null,
      after: r.after ?? null,
      reason: r.reason || 'sale',
      at: r.createdAt,
    }));
  }

  /**
   * What to buy next.
   *
   * Velocity comes from the sale movements already being recorded; lead time is the pharmacy's own figure. The suggestion is velocity × (lead time + three days of
   * cover) minus what is on the shelf — a starting quantity a buyer can adjust, not an order.
   */
  async reorderSuggestions(ownerId: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id reorderLeadDays').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const leadDays = Math.max(1, Math.min(60, Number((vendor as any).reorderLeadDays) || 7));
    const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);

    const [products, movements] = await Promise.all([
      this.productModel.find({ vendor: (vendor as any)._id }).select('name stockUnits lowStockThreshold variants').lean().exec(),
      (this.orderModel.db as any)
        .collection('stockmovements')
        .find({ vendor: (vendor as any)._id, reason: 'sale', createdAt: { $gte: since } })
        .project({ product: 1, delta: 1 })
        .toArray(),
    ]);

    const soldByProduct = new Map<string, number>();
    movements.forEach((m: any) => {
      const key = String(m.product);
      soldByProduct.set(key, (soldByProduct.get(key) || 0) + Math.abs(Number(m.delta) || 0));
    });

    return products
      .map((p: any) => {
        const sold30 = soldByProduct.get(String(p._id)) || 0;
        if (sold30 <= 0) return null;

        const perDay = sold30 / 30;
        const cover = Math.ceil(perDay * (leadDays + 3));
        const onShelf = p.stockUnits === null || p.stockUnits === undefined ? null : Number(p.stockUnits);
        if (onShelf === null) return null;

        const suggested = Math.max(0, cover - onShelf);
        const atRisk = onShelf <= Number(p.lowStockThreshold || 0) || (perDay > 0 && onShelf / perDay <= leadDays);

        if (!atRisk && suggested <= 0) return null;

        return {
          product: p.name,
          productId: String(p._id),
          onShelf,
          soldLast30: sold30,
          perDay: Number(perDay.toFixed(2)),
          leadDays,
          suggested,
          reason: onShelf <= Number(p.lowStockThreshold || 0) ? 'below threshold' : `covers ${Math.floor(onShelf / Math.max(perDay, 0.01))} days`,
        };
      })
      .filter(Boolean)
      .sort((a: any, b: any) => b.suggested - a.suggested)
      .slice(0, 10);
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

    // Ratings: what customers said, not just how much they spent.
    const reviewRows = await (this.orderModel.db as any)
      .collection('vendorreviews')
      .find({ vendor: vendorId, isActive: { $ne: false }, createdAt: { $gte: from } })
      .project({ rating: 1 })
      .toArray();
    const ratingValues = reviewRows.map((r: any) => Number(r.rating) || 0).filter((n: number) => n > 0);
    const ratings = {
      count: ratingValues.length,
      average: ratingValues.length ? Number((ratingValues.reduce((a: number, b: number) => a + b, 0) / ratingValues.length).toFixed(1)) : null,
      distribution: [5, 4, 3, 2, 1].map((star) => ({ star, count: ratingValues.filter((r: number) => r === star).length })),
    };

    const reorder = await this.reorderSuggestions(ownerId).catch(() => []);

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
      ratings,
      reorder,
      topProducts: [...productTotals.values()].sort((a, b) => b.revenue - a.revenue).slice(0, 8),
      zeroResultSearches: zeroSearches.map((s: any) => ({ term: s._id, count: s.count })),
    };
  }
}
