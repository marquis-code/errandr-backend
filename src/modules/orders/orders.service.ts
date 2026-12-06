import {
  Injectable, NotFoundException, BadRequestException, Inject, forwardRef, Logger, ForbiddenException, InternalServerErrorException, HttpException
} from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { v4 as uuidv4 } from 'uuid';
import { Order, OrderStatus, PaymentStatus, OrderType, LocationType } from './schemas/order.schema';
import { DeliveryBid, DeliveryBidStatus } from './schemas/delivery-bid.schema';

import { Vendor, VendorStatus } from '../vendors/schemas/vendor.schema';
import { Errander, ErranderStatus } from '../erranders/schemas/errander.schema';
import { User } from '../users/schemas/user.schema';
import { Product } from '../products/schemas/product.schema';
import { MenuItem } from '../menu/schemas/menu-item.schema';
import { MenuPack } from '../menu/schemas/menu-pack.schema';
import { SystemSetting } from '../admin/schemas/system-setting.schema';
import { RedisService } from '../redis/redis.service';
import { InjectQueue } from '@nestjs/bull';
import { Queue } from 'bull';
import { WalletsService } from '../wallets/wallets.service';
import { EmailService } from '../email/email.service';
import { PaystackService } from '../payments/paystack.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationsGateway } from '../notifications/notifications.gateway';
import { ChatService } from '../chat/chat.service';
import { BatchDeliveryService } from './batch-delivery.service';
import { augmentVendor } from '../../utils/vendor-helpers';
import { RewardsService } from '../rewards/rewards.service';
import { ErrandersService } from '../erranders/erranders.service';
import { NinjaShiftsService } from '../erranders/ninja-shifts.service';
import { MapboxService } from '../mapbox/mapbox.service';
import { PromoCodesService } from '../promo-codes/promo-codes.service';
import * as bcrypt from 'bcryptjs';

import { ModuleRef } from '@nestjs/core';
import { ExamModeService } from '../exam-mode/exam-mode.service';
import { NegotiationGateway } from './gateways/negotiation.gateway';
import { InstitutionResolver } from '../institutions/institution-resolver.service';
import { InstitutionsService } from '../institutions/institutions.service';

/** The founding campus, used when an order has no campus to inherit. */
const DEFAULT_INSTITUTION_ID = new Types.ObjectId('6ad26b70fda36e944287748c');

function accountMask(value: string): string {
  const digits = String(value || '').replace(/\D/g, '');
  return digits.length >= 4 ? `••••${digits.slice(-4)}` : digits;
}

@Injectable()
export class OrdersService {
  private readonly logger = new Logger(OrdersService.name);

  constructor(
    @InjectModel(Order.name) private orderModel: Model<Order>,
    @InjectModel(Vendor.name) private vendorModel: Model<Vendor>,
    @InjectModel(Errander.name) private erranderModel: Model<Errander>,
    @InjectModel(Product.name) private productModel: Model<Product>,
    @InjectModel(MenuItem.name) private menuItemModel: Model<MenuItem>,
    @InjectModel(MenuPack.name) private menuPackModel: Model<MenuPack>,
    @InjectModel(User.name) private userModel: Model<User>,
    @InjectModel(SystemSetting.name) private settingModel: Model<SystemSetting>,
    @InjectModel('ErrandPool') private errandPoolModel: Model<any>,
    @InjectModel(DeliveryBid.name) private deliveryBidModel: Model<DeliveryBid>,
    private redisService: RedisService,
    @InjectQueue('orders') private orderQueue: Queue,
    @Inject(forwardRef(() => WalletsService)) private walletsService: WalletsService,
    private emailService: EmailService,
    @Inject(forwardRef(() => PaystackService)) private paystackService: PaystackService,
    private notificationsService: NotificationsService,
    private notificationsGateway: NotificationsGateway,
    private chatService: ChatService,
    private batchDeliveryService: BatchDeliveryService,
    private rewardsService: RewardsService,
    private mapboxService: MapboxService,
    private promoCodesService: PromoCodesService,
    private moduleRef: ModuleRef,
    @Inject(forwardRef(() => ErrandersService))
    private errandersService: ErrandersService,
    @Inject(forwardRef(() => NinjaShiftsService))
    private ninjaShiftsService: NinjaShiftsService,
    private institutionResolver: InstitutionResolver,
    private institutionsService: InstitutionsService,
  ) { }

  /**
   * Campus tenancy. Returns the institution every result of a request must be
   * restricted to, or `null` when the request must not be scoped (guests and
   * legacy clients) — in which case the caller leaves its query untouched.
   */
  private async resolveInstitution(req?: any): Promise<Types.ObjectId | null> {
    if (!req) return null;
    return this.institutionResolver.resolve(req);
  }

  /**
   * Write-time stamping for a new order, per the design contract:
   *   1. the ordering student's institution,
   *   2. otherwise the vendor's institution (authoritative for that order),
   *   3. otherwise unset — never invent one.
   *
   * `customer` may be passed when the caller already loaded the user document.
   */
  private async resolveOrderInstitution(customerId: string, vendor?: any, customer?: any): Promise<Types.ObjectId | undefined> {
    const customerDoc = customer ?? (Types.ObjectId.isValid(customerId)
      ? await this.userModel.findById(customerId).select('institution').lean()
      : null);

    const customerInstitution = this.toObjectId(customerDoc?.institution);
    if (customerInstitution) return customerInstitution;

    const vendorInstitution = this.toObjectId(vendor?.institution);
    if (vendorInstitution) return vendorInstitution;

    // Neither the customer nor the vendor belongs to a campus.
    //
    // Leaving it unset produced orders that belonged to nobody: an errand raised by a student
    // with no campus on their record took whichever campus the app had selected, and the board
    // then hid it from every rider who could actually have taken it. CMUL is the founding
    // campus and the default until the customer picks their own.
    return DEFAULT_INSTITUTION_ID;
  }

  /** Accepts an ObjectId or a populated document, returns an ObjectId or undefined. */
  private toObjectId(value: any): Types.ObjectId | undefined {
    if (!value) return undefined;
    const id = typeof value === 'object' && value._id ? value._id : value;
    if (id instanceof Types.ObjectId) return id;
    if (typeof id === 'string' && Types.ObjectId.isValid(id)) return new Types.ObjectId(id);
    return undefined;
  }

  private get examModeService(): ExamModeService {
    return this.moduleRef.get(ExamModeService, { strict: false });
  }

  private get negotiationGateway(): NegotiationGateway {
    return this.moduleRef.get(NegotiationGateway, { strict: false });
  }

  /**
   * Retry helper for transient MongoDB errors (ECONNRESET, network timeouts)
   */
  private async withRetry<T>(operation: () => Promise<T>, label: string, maxRetries = 3): Promise<T> {
    for (let attempt = 1; attempt <= maxRetries; attempt++) {
      try {
        return await operation();
      } catch (error: any) {
        const isTransient = error?.message?.includes('ECONNRESET') ||
          error?.message?.includes('ETIMEDOUT') ||
          error?.message?.includes('MongoNetworkError') ||
          error?.name === 'MongoNetworkError' ||
          error?.name === 'MongoNetworkTimeoutError';

        if (isTransient && attempt < maxRetries) {
          const delay = attempt * 200;
          this.logger.warn(`[${label}] Transient error (attempt ${attempt}/${maxRetries}), retrying in ${delay}ms: ${error.message}`);
          await new Promise(resolve => setTimeout(resolve, delay));
          continue;
        }
        throw error;
      }
    }
    throw new InternalServerErrorException('Max retries exceeded');
  }

  async getBatchStatus() {
    return this.batchDeliveryService.getBatchStatus();
  }

  /**
   * The number to message.
   *
   * Some accounts keep a separate whatsappNumber; when it exists it is the one the bot can actually reach.
   */
  private phoneOf(user: any): string | null {
    if (!user) return null;
    return user.whatsappNumber || user.phone || null;
  }

  private async notifyOrderStatusUpdate(order: any, status: OrderStatus, note?: string) {
    const title = 'Order Update';
    let body = `Your order #${order.orderNumber} is now ${status.replace(/_/g, ' ').toLowerCase()}`;
    if (status === OrderStatus.AWAITING_PAYMENT) {
      body = `🎉 Great news! An Errand Ninja accepted your custom errand #${order.orderNumber}. Tap here to complete your escrow payment so they can begin.`;
    }
    if (order.deliveryPin && (status === OrderStatus.PICKED_UP || status === OrderStatus.IN_TRANSIT)) {
      body = `Your order #${order.orderNumber} is on the way! 🔑 Delivery PIN: ${order.deliveryPin}. Give this code to your rider.`;
    }

    const customerId = order.customer?._id || order.customer;
    const erranderId = order.errander?._id || order.errander;
    const vendorOwnerId = order.vendor?.owner?._id || order.vendor?.owner;

    const statusData = { orderId: order._id.toString(), status, orderNumber: order.orderNumber, deliveryPin: order.deliveryPin };

    // Milestone control: Only send SMS for major order state changes
    const majorStatuses = [
      OrderStatus.CONFIRMED,
      OrderStatus.PICKED_UP,
      OrderStatus.IN_TRANSIT,
      OrderStatus.DELIVERED,
      OrderStatus.CANCELLED
    ];
    const skipSms = !majorStatuses.includes(status);

    // A rider taking a paid order is news the customer has been waiting for; it used to be skipped entirely.
    if (customerId && note === 'Order accepted by errander' && status !== OrderStatus.AWAITING_PAYMENT) {
      const riderName = order.errander?.firstName
        ? `${order.errander.firstName} ${order.errander.lastName || ''}`.trim()
        : 'your Errand Ninja';
      const assignedBody = `${riderName} accepted order #${order.orderNumber} and is on the way to collect it.`;
      await this.notificationsService.sendNotification(customerId.toString(), {
        title: 'Errand Ninja assigned',
        body: assignedBody,
        type: 'ORDER_STATUS_UPDATE',
        data: statusData,
        skipSms: false,
      });
      this.notificationsGateway.sendOrderStatusUpdate(customerId.toString(), {
        title: 'Errand Ninja assigned',
        body: assignedBody,
        ...statusData,
      });
      this.userModel
        .findById(customerId)
        .select('firstName whatsappNumber phone')
        .then((cust: any) => {
          const phone = this.phoneOf(cust);
          if (!phone) return;
          return this.notificationsService.sendWhatsApp(
            phone,
            [
              `Hi ${cust.firstName || 'there'}, Erranders Bot here 🤖`,
              '',
              `${riderName} has accepted your order #${order.orderNumber} and is heading to pick it up.`,
              '',
              'You can follow the rider live in the app.',
            ].join('\n'),
          );
        })
        .catch((e: any) => this.logger.warn(`Rider-assigned WhatsApp failed for #${order.orderNumber}: ${e.message}`));
    }

    // Notify Customer (stored + real-time)
    if (customerId && (status === OrderStatus.AWAITING_PAYMENT || note !== 'Order accepted by errander')) {
      await this.notificationsService.sendNotification(customerId.toString(), {
        title, body, type: 'ORDER_STATUS_UPDATE', data: statusData, skipSms
      });
      this.notificationsGateway.sendOrderStatusUpdate(customerId.toString(), {
        title, body, ...statusData,
      });

      // WhatsApp Updates for Customer via Evolution API
      this.notificationsService.sendOrderWhatsApp(order, status).catch(e => {
        this.logger.warn(`Failed to dispatch order status WhatsApp for #${order.orderNumber}: ${e.message}`);
      });

      // Send dedicated SMS and WhatsApp with the 4-digit Delivery PIN when the rider collects the order
      if ((status === OrderStatus.PICKED_UP || status === OrderStatus.IN_TRANSIT) && order.deliveryPin) {
        this.userModel.findById(customerId).select('firstName whatsappNumber phone').then(customerUser => {
          const pinText = `Erranders: Your Errand Ninja has picked up order #${order.orderNumber}! Your 4-digit Delivery PIN is: ${order.deliveryPin}. Share this PIN with the rider upon arrival to collect your order.`;
          if (customerUser?.phone) {
            this.notificationsService.sendSMS(customerUser.phone, pinText, { forceSms: true })
              .catch(e => this.logger.warn(`Failed to send Delivery PIN SMS: ${e.message}`));
          }
          const waPhone = this.phoneOf(customerUser);
          if (waPhone) {
            this.notificationsService.sendWhatsApp(
              waPhone,
              [
                `Hi ${(customerUser as any).firstName || 'there'}, Erranders Bot here 🤖`,
                '',
                `Your rider has collected order #${order.orderNumber}.`,
                '',
                `*Delivery PIN: ${order.deliveryPin}*`,
                'Give this code to the rider when they arrive. Do not share it before the items are in your hands.',
              ].join('\n'),
            ).catch(e => this.logger.warn(`Delivery PIN WhatsApp failed for #${order.orderNumber}: ${e.message}`));
          }
        }).catch(e => this.logger.warn(`Error finding customer for Delivery PIN: ${e.message}`));
      }
    }

    // Notify Errander if assigned (stored + real-time)
    if (erranderId && note !== 'Order accepted by errander') {
      const erranderBody = `Order #${order.orderNumber} status changed to ${status.replace(/_/g, ' ').toLowerCase()}`;
      await this.notificationsService.sendNotification(erranderId.toString(), {
        title: 'Delivery Update', body: erranderBody, type: 'ORDER_STATUS_UPDATE', data: statusData, skipSms
      });
      this.notificationsGateway.sendOrderStatusUpdate(erranderId.toString(), {
        title: 'Delivery Update', body: erranderBody, ...statusData,
      });
    }

    // Notify Vendor Owner (stored + real-time)
    if (vendorOwnerId) {
      await this.notificationsService.sendOrderStatusToVendor(
        vendorOwnerId.toString(), order, status, skipSms
      );
      this.notificationsGateway.sendOrderStatusUpdate(vendorOwnerId.toString(), {
        title: '📦 Order Update',
        body: `Order #${order.orderNumber} is now ${status.replace(/_/g, ' ')}`,
        ...statusData,
      });
    }

    // Nudge unassigned erranders if vendor makes progress
    if (!erranderId && order.type !== OrderType.CUSTOM_ERRAND && [OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP].includes(status as any)) {
      const isPreparing = status === OrderStatus.PREPARING;
      const creativeBody = isPreparing
        ? `🔥 A vendor just started preparing an order! Accept it now to pick it up exactly when it's hot!`
        : `🚨 An order is ready and waiting at the counter! Quick pickup available, grab it now!`;

      // We use broadcastNewOrderToErranders so the errander app prompts it like a fresh order availability
      // and has the fully populated payload (prevents 'Store Order' bug)
      await this.broadcastNewOrderToErranders(order);
    }
  }

  /**
   * Broadcast a new paid order to ALL connected erranders so they can accept it.
   */
  async broadcastNewOrderToErranders(order: any): Promise<void> {
    const populated = await this.orderModel.findById(order._id)
      .populate('vendor', 'storeName logo address location')
      .populate('customer', 'firstName lastName deliveryAddress erranderGenderPreference gender');

    if (!populated) return;

    let vendorName = 'Store';
    let vendorAddress = 'N/A';

    if (populated.type === OrderType.CUSTOM_ERRAND) {
      vendorName = 'CUSTOM ERRAND';
      vendorAddress = populated.customDetails?.pickupLocation || 'Custom Pickup';
    } else {
      vendorName = (populated.vendor as any)?.storeName || 'Store';
      vendorAddress = (populated.vendor as any)?.address || 'N/A';
    }

    const orderData = {
      orderId: populated._id,
      orderNumber: populated.orderNumber,
      vendorName,
      vendorLogo: (populated.vendor as any)?.logo,
      vendorAddress,
      customerName: `${(populated.customer as any)?.firstName || ''} ${(populated.customer as any)?.lastName || ''}`.trim(),
      customerGender: (populated.customer as any)?.gender,
      isGroupOrder: populated.isGroupOrder || false,
      deliveryAddress: populated.deliveryAddress || (populated.customer as any)?.deliveryAddress || 'N/A',
      items: populated.items?.map(i => ({ name: i.name, qty: i.quantity, price: i.price })) || [],
      packs: populated.packs?.map(p => ({
        name: p.name,
        items: p.items?.map(i => ({ name: i.name, qty: i.quantity, price: i.price })) || []
      })) || [],
      itemCount: populated.items?.length || 0,
      subtotal: populated.subtotal,
      deliveryFee: populated.deliveryFee,
      total: populated.total,
      erranderPayout: (populated.deliveryFee >= 300 && (!populated.erranderPayout || populated.erranderPayout < 300)) ? populated.deliveryFee : populated.erranderPayout,
      erranderShare: populated.erranderShare || populated.erranderPayout || (populated.deliveryFee >= 300 ? populated.deliveryFee : 0) || 0,
      status: populated.status,
      type: populated.type,
      locationType: (populated as any).locationType,
      proposedDeliveryFee: (populated as any).proposedDeliveryFee,
      createdAt: (populated as any).createdAt,
      customDetails: populated.customDetails,
    };

    // Broadcast via Redis to all backend instances (Render compatibility)
    await this.notificationsService.broadcastNewOrder(orderData);
    this.logger.log(`Broadcasted order ${populated.orderNumber} to all erranders via Redis`);

    // Every rider who is online — available or busy, any tier.
    try {
      const busyErranders = await this.erranderModel
        .find(this.notifiableErranderFilter())
        .populate('user', 'fcmToken phone gender');

      const preference = (populated.customer as any)?.erranderGenderPreference || 'Both';
      let filteredErranders = busyErranders;

      if (preference !== 'Both' && preference !== 'Any') {
        filteredErranders = busyErranders.filter(e => {
          const gender = (e.user as any)?.gender;
          return gender && gender.toLowerCase() === preference.toLowerCase();
        });

        if (filteredErranders.length === 0) {
          this.logger.warn(`No busy erranders matching gender preference '${preference}', falling back to all busy erranders.`);
          filteredErranders = busyErranders;
        }
      }

      const comms = await this.notificationsService.getCommunicationsSettingsCached();
      const feeDisplay = orderData.type === 'custom_errand' ? (orderData.deliveryFee || 0) : 300;
      const orderNumberStr = orderData.orderNumber || String(orderData.orderId || '').slice(-6);

      // ─── Customer Service Shift Timetable: Alert On-Duty Customer Service Rep(s) ───
      let dutyStatus: any = null;
      try {
        dutyStatus = await this.ninjaShiftsService.getCurrentDutyRecipients();
        if (dutyStatus?.enabled) {
          this.logger.log(
            `[CSRShiftSchedule] Order #${orderNumberStr}: active=${dutyStatus.isShiftActive}, day=${dutyStatus.currentDay}, shift=${dutyStatus.currentShift?.name || 'Off-Hours'}, onDutyCSR=${dutyStatus.onDutyNames.join(', ') || 'None'}`
          );
        }
      } catch (err: any) {
        this.logger.warn(`[CSRShiftSchedule] Failed to resolve duty status: ${err.message}`);
      }

      // The manager no longer gets a direct message for every order.
      //
      // One WhatsApp per order to the operations manager is noise at any volume — the CS group
      // and the on-duty rep already see it, and a per-order DM trains the manager to ignore the
      // number entirely. Set communications.managerOrderAlertsEnabled to restore it.
      if (comms?.whatsappEnabled !== false && dutyStatus?.managerPhone && comms?.managerOrderAlertsEnabled === true) {
        this.logger.log(`[CSRShiftSchedule] Alerting Manager '${dutyStatus.managerName || 'Kim'}' (${dutyStatus.managerPhone}) via WhatsApp for order #${orderNumberStr}`);
        this.notificationsService.notifyNinjaNewErrand(dutyStatus.managerPhone, {
          storeName: vendorName,
          orderNumber: orderNumberStr,
          deliveryFee: feeDisplay,
          isBarter: Boolean((order as any)?.isBarter),
        }).catch(e => this.logger.warn(`Failed to send WhatsApp to manager ${dutyStatus.managerName || 'Kim'}: ${e.message}`));
      }

      // ─── Direct WhatsApp Bot Alert to On-Duty Customer Service Rep ───
      if (dutyStatus?.enabled && dutyStatus.isShiftActive && dutyStatus.onDutyNinjas?.length > 0) {
        if (comms?.whatsappEnabled !== false) {
          for (const rep of dutyStatus.onDutyNinjas) {
            if (rep.phone) {
              this.logger.log(`[CSRShiftSchedule] Alerting ON-DUTY Customer Service Rep '${rep.name}' (${rep.phone}) via WhatsApp for order #${orderNumberStr}`);
              this.notificationsService.notifyNinjaNewErrand(rep.phone, {
                storeName: vendorName,
                orderNumber: orderNumberStr,
                deliveryFee: feeDisplay,
          isBarter: Boolean((order as any)?.isBarter),
              }).catch(e => this.logger.warn(`Failed to send WhatsApp to on-duty CSR ${rep.name}: ${e.message}`));
            }
          }
        }
      } else if (dutyStatus?.enabled && !dutyStatus.isShiftActive && dutyStatus.offHoursFallback === 'none') {
        this.logger.log(`[CSRShiftSchedule] Order #${orderNumberStr} arrived during off-hours (no shift active). Off-hours fallback is 'none'. Suppressing rider alerts.`);
        return;
      }

      // ─── Channel A: Dedicated Erranders Ninja WhatsApp Group (Zero Ban Risk) ───
      // Posting to 1 WhatsApp group alerts ALL campus riders on the web app without triggering Meta spam filters
      if (comms?.whatsappEnabled !== false && comms?.whatsappNinjaGroupJid) {
        this.logger.log(`Dispatching errand #${orderNumberStr} to official Ninja WhatsApp Group: ${comms.whatsappNinjaGroupJid}`);
        await this.notificationsService.notifyNinjaNewErrand(comms.whatsappNinjaGroupJid, {
          storeName: vendorName,
          orderNumber: orderNumberStr,
          deliveryFee: feeDisplay,
          isBarter: Boolean((order as any)?.isBarter),
        }).catch(e => this.logger.warn(`Ninja WhatsApp Group broadcast failed: ${e.message}`));
      }

      // ─── Channel B: Individual Rider Notifications (Web App / SMS / Paced WhatsApp) ───
      let directWaDispatched = 0;
      const maxDirectWa = comms?.whatsappNinjaBatchLimit || 4; // Max 4 riders per wave to prevent bans

      for (const e of filteredErranders) {
        if (e.user) {
          const userObj = e.user as any;

          if (userObj.fcmToken) {
            this.notificationsService.sendPushNotification(userObj.fcmToken, {
              title: '🚨 NEW ERRAND AVAILABLE!',
              body: `An order from ${vendorName} needs an Errand Ninja right now! 💰 ₦${feeDisplay} instant fee`,
              data: { type: 'NEW_ORDER', orderId: orderData.orderId.toString() },
            }).catch(e => this.logger.error(`Push failed: ${e.message}`));
          }
          if (userObj.phone) {
            this.notificationsService.sendSMS(userObj.phone, `🚨 NEW ERRAND AVAILABLE! An order from ${vendorName} needs an Errand Ninja right now! ₦${feeDisplay} fee`)
              .catch(e => this.logger.error(`SMS failed: ${e.message}`));

            // Direct WhatsApp when there is no group, or to a busy tier 3 rider who should not have to
            // watch the group.
            //
            // With a group configured this used to skip DMs entirely. That is fine for riders
            // sitting idle, who will see the group post — but a busy Pro is mid-delivery, is the
            // one most likely to take the next job, and is exactly the person least likely to be
            // reading a group chat. They get their own message as well.
            const isBusyPro =
              Number((e as any).verificationLevel) === 3 &&
              String((e as any).status || '').toLowerCase() === 'busy';
            const needsDirectDm = !comms?.whatsappNinjaGroupJid || isBusyPro;

            if (needsDirectDm && comms?.whatsappNinjaBroadcastEnabled === true && directWaDispatched < maxDirectWa) {
              const cooldownKey = `notif:ninja_cooldown:${userObj.phone}`;
              const onCooldown = await (this.notificationsService as any).redisService.get(cooldownKey);
              if (!onCooldown) {
                await (this.notificationsService as any).redisService.set(cooldownKey, '1', 300); // 5-min cooldown per rider
                this.notificationsService.notifyNinjaNewErrand(userObj.phone, {
                  storeName: vendorName,
                  orderNumber: orderNumberStr,
                  deliveryFee: feeDisplay,
                  isBarter: Boolean((order as any)?.isBarter),
                  variantIndex: directWaDispatched,
                }).catch(e => this.logger.warn(`Ninja WhatsApp DM failed: ${e.message}`));
                directWaDispatched++;
              }
            }
          }
        }
      }
    } catch (e) {
      this.logger.error(`Failed to push notification to erranders: ${e}`);
    }
  }



  /**
   * Who should be told about a new errand.
   *
   * Online is the only test: available riders have said they will take work, and busy riders
   * are mid-delivery but want to see what is next. Offline riders are left alone.
   *
   * Tier used to be part of this, which meant a verified but new rider could sit online and
   * hear nothing. The two broadcast paths also disagreed — one pushed to busy riders only,
   * the other to available riders only — so a rider could fall through both.
   */
  private notifiableErranderFilter(): Record<string, any> {
    // Tier 3 riders, plus anyone currently on a delivery.
    //
    // Tier 2 cannot take orders yet, so telling them about one is noise they cannot act on —
    // and it trains them to ignore the bot before they are even able to use it. Busy is the
    // exception: a rider mid-delivery is proven and is picking up the next job.
    //
    // Offline is excluded on both sides. A tier 3 rider who has stepped away cannot act
    // either, and messaging them was how the audience reached almost the whole roster.
    const online = [ErranderStatus.AVAILABLE, ErranderStatus.BUSY, 'available', 'busy', 'Available', 'Busy'];
    return {
      $or: [
        { verificationLevel: 3, status: { $in: online } },
        { status: { $in: [ErranderStatus.BUSY, 'busy', 'Busy'] } },
      ],
    };
  }

  async createFromBarter(data: any): Promise<Order> {
    this.logger.log(`createFromBarter() payload: ${JSON.stringify(data)}`);
    const adminUser = await this.userModel.findOne({ role: 'admin' }).exec();
    if (!adminUser) {
      throw new InternalServerErrorException('No admin user found to act as customer for Barter errand');
    }

    /*
     * One order per barter transaction.
     *
     * A dispatch that times out, a retry, or a manual re-fire used to create another order for the same trade, which is
     * why three identical errands sat in the table for one purchase. If a live order already exists for this
     * transaction, that is the order.
     */
    const incomingTxId = String(data.barterTransactionId || data.transactionId || '').trim();
    if (incomingTxId) {
      const existing = await this.orderModel
        .findOne({ barterTransactionId: incomingTxId, status: { $ne: OrderStatus.CANCELLED } })
        .sort({ createdAt: -1 });
      if (existing) {
        this.logger.log(`Barter dispatch for ${incomingTxId} already has order ${existing.orderNumber}; reusing it`);
        return existing;
      }
    }

    const runnerFee = Math.max(300, Number(data.fee || data.runnerFee) || 500);
    let desc = data.description || 'Barter Delivery';
    if (!desc.startsWith('Barter Delivery')) {
      desc = `Barter Delivery: ${desc}`;
    }

    const txId = data.barterTransactionId || data.transactionId;
    if (txId && !desc.includes('[Barter Tx ID:')) {
      desc += `\n[Barter Tx ID: ${txId}]`;
    }

    // Resolve target institution from Barter payload if provided (by ID, slug, or university name),
    // but CRITICALLY NEVER fall back to the platform admin's campus, which previously trapped
    // all Barter errands on CMUL and made them invisible to riders on other campuses.
    let targetInstitution: Types.ObjectId | undefined;
    if (data.institution && Types.ObjectId.isValid(data.institution)) {
      targetInstitution = new Types.ObjectId(data.institution);
    } else if (data.university || data.campus) {
      const uniQuery = String(data.university || data.campus).trim();
      try {
        const found = await this.institutionsService.findByIdOrSlug(uniQuery.toLowerCase());
        if (found) targetInstitution = found._id as Types.ObjectId;
      } catch {
        try {
          const all = await this.institutionsService.findAll(false);
          const match = all.find(i => 
            i.shortName?.toLowerCase() === uniQuery.toLowerCase() ||
            i.name?.toLowerCase().includes(uniQuery.toLowerCase()) ||
            i.slug?.toLowerCase() === uniQuery.toLowerCase()
          );
          if (match) targetInstitution = match._id as Types.ObjectId;
        } catch (e) {
          this.logger.warn(`Failed to resolve institution for university ${uniQuery}: ${e}`);
        }
      }
    }

    const payload = {
      type: 'custom_errand',
      pickupLocation: data.pickupAddress || data.pickupLocation || 'Seller Campus Location',
      dropoffLocation: data.dropoffAddress || data.dropoffLocation || 'Buyer Campus Delivery Address',
      description: desc,
      runnerFee,
      proposedDeliveryFee: runnerFee,
      estimatedItemCost: 0,
      // The order schema accepts card, wallet or transfer. 'cash' was rejected by validation, which is why
      // every Barter dispatch answered 500 and no rider ever saw the errand.
      paymentMethod: 'transfer',
      deliveryOption: 'use_an_errander',
      institution: targetInstitution || undefined,
      skipInstitutionFallback: true,
      isBarter: true,
      barterTransactionId: txId ? String(txId).trim() : undefined,
      isNegotiating: data.isNegotiating !== false,
    };

    // Barter is the one legitimate unpaid path: the platform settles it separately.
    return this.create(adminUser._id.toString(), payload, undefined, { trustedUnpaid: true });
  }


  /**
   * Places a vendor order for a customer on their behalf, priced by the server.
   *
   * The admin supplies only what a person on a call would know: the customer, the vendor
   * and the items. Prices come from the catalogue and the delivery fee from the vendor's
   * own settings, so the total cannot be typed wrong.
   */
  async createVendorOrderForAdmin(
    customerId: string,
    vendorId: string,
    lines: Array<{ productId: string; quantity?: number }>,
    extras: { deliveryAddress?: string; recipientName?: string; recipientPhone?: string; notes?: string } = {},
  ): Promise<Order> {
    if (!Types.ObjectId.isValid(customerId)) throw new BadRequestException('Invalid customerId');
    if (!Types.ObjectId.isValid(vendorId)) throw new BadRequestException('Invalid vendorId');

    const vendor: any = await this.vendorModel.findById(vendorId).lean().exec();
    if (!vendor) throw new NotFoundException('Vendor not found');

    const items: any[] = [];
    let subtotal = 0;

    for (const line of lines) {
      if (!Types.ObjectId.isValid(String(line?.productId))) {
        throw new BadRequestException(`Invalid product: ${line?.productId}`);
      }
      const quantity = Math.max(1, Number(line.quantity) || 1);

      // A product may live in either catalogue; accept whichever the vendor actually has.
      const product: any =
        (await this.productModel.findOne({ _id: line.productId, vendor: vendorId }).lean().exec()) ||
        (await this.menuItemModel.findOne({ _id: line.productId, vendor: vendorId }).lean().exec());

      if (!product) {
        throw new BadRequestException('That item does not belong to this vendor');
      }

      const price = Number(product.price ?? product.pricePerPortion ?? 0);
      items.push({
        product: product._id,
        name: product.name,
        price,
        image: product.image || (Array.isArray(product.images) ? product.images[0] : undefined),
        quantity,
        subtotal: price * quantity,
        customizations: [],
      });
      subtotal += price * quantity;
    }

    const deliveryFee = Number(vendor.deliveryFee ?? 150);

    const payload = {
      vendorId,
      items,
      subtotal,
      deliveryFee,
      serviceFee: 0,
      platformProcessingFee: 0,
      packagingFee: 0,
      total: subtotal + deliveryFee,
      deliveryOption: 'use_an_errander',
      deliveryMode: 'delivery',
      recipientName: extras.recipientName || 'Customer',
      recipientPhone: extras.recipientPhone,
      specificAddress: extras.deliveryAddress,
      deliveryAddress: extras.deliveryAddress,
      vendorNote: extras.notes || '',
      notes: extras.notes || 'Placed by support on the customer\'s behalf',
    };

    return this.create(customerId, payload);
  }

  /**
   * Everything that can stop a pharmacy order, answered before the order is placed.
   *
   * The checkout calls this before payment, so a 28+ medicine is refused while the person is still looking at their basket,
   * with the sentence the backend would have thrown — instead of after Pay, when all they saw was "Failed to create order".
   *
   * Keep this in step with the gate inside create(); both read the same product fields.
   */
  async evaluatePharmacyGate(
    customerId: string,
    data: any,
    products: any[],
  ): Promise<{
    issues: Array<{ code: string; message: string; productId?: string }>;
    requiresRx: boolean;
    requiresColdChain: boolean;
  }> {
    const issues: Array<{ code: string; message: string; productId?: string }> = [];
    const rxItems = products.filter(
      (p: any) => p.requiresPrescription === true || p.prescriptionType === 'pom' || p.prescriptionType === 'controlled',
    );
    const coldChainItems = products.filter((p: any) => p.isColdChain === true);

    const hasPrescription =
      Boolean(data?.prescriptionReference) ||
      Boolean(data?.prescriptionImage) ||
      Boolean((data?.prescriptionImages || []).length);

    if (rxItems.length > 0 && !hasPrescription) {
      issues.push({
        code: 'prescription_required',
        productId: String(rxItems[0]._id),
        message: `${rxItems[0].name} needs a prescription. Upload a photo of it, or ask the pharmacy to review it in chat, before placing this order.`,
      });
    }

    const controlled = rxItems.filter((p: any) => p.prescriptionType === 'controlled');
    if (controlled.length > 0 && !data?.recipientIdNumber) {
      issues.push({
        code: 'recipient_id_required',
        productId: String(controlled[0]._id),
        message: `${controlled[0].name} requires ID on handover. Add the recipient's ID number so the rider can verify who receives it.`,
      });
    }

    // The pharmacy's own minimum loose count, so the checkout says it before the order is attempted.
    const preflightLines = (data?.packs || []).flatMap((pack: any) => pack.items || []).concat(data?.items || []);
    preflightLines.forEach((line: any) => {
      if (String(line.unit || 'pack') === 'pack') return;
      const pData: any = products.find((p: any) => String(p._id) === String(line.product || line.productId));
      if (!pData) return;
      const minimum = Math.max(1, Number(pData.minLooseQty) || 1);
      if (Number(line.quantity) < minimum) {
        const unit = String(pData.looseUnitLabel || pData.saleUnit || 'unit');
        issues.push({
          code: 'loose_minimum',
          productId: String(pData._id),
          message: `${pData.name} is sold loose in multiples of ${minimum} ${unit}s at this pharmacy.`,
        });
      }
    });

    const ageGated = products.filter((p: any) => Number(p.minimumAge) > 0);
    if (ageGated.length > 0) {
      const customer = await this.userModel.findById(customerId).select('dateOfBirth').lean().exec();
      const dob = (customer as any)?.dateOfBirth;
      if (!dob) {
        issues.push({
          code: 'date_of_birth_missing',
          productId: String(ageGated[0]._id),
          message: `${ageGated[0].name} is age restricted. Add your date of birth to your profile so we can confirm you are old enough.`,
        });
      } else {
        const age = Math.floor((Date.now() - new Date(dob).getTime()) / (365.25 * 24 * 60 * 60 * 1000));
        if (age < Number(ageGated[0].minimumAge)) {
          issues.push({
            code: 'age_restricted',
            productId: String(ageGated[0]._id),
            message: `${ageGated[0].name} can only be sold to customers aged ${ageGated[0].minimumAge} or over.`,
          });
        }
      }
    }

    const expired = products.filter((p: any) => p.expiryDate && new Date(p.expiryDate) < new Date());
    if (expired.length > 0) {
      issues.push({
        code: 'expired_stock',
        productId: String(expired[0]._id),
        message: `${expired[0].name} has passed its expiry date and cannot be dispensed. The pharmacy has been notified.`,
      });
    }

    return { issues, requiresRx: rxItems.length > 0, requiresColdChain: coldChainItems.length > 0 };
  }

  /** The product ids a checkout payload refers to, in either the packs or items shape. */
  private productIdsFrom(data: any): string[] {
    const ids = new Set<string>();
    const push = (value: any) => {
      const id = value?.toString?.();
      if (id) ids.add(id);
    };
    (data?.items || []).forEach((item: any) => push(item.product || item.productId));
    (data?.packs || []).forEach((pack: any) => (pack.items || []).forEach((item: any) => push(item.product || item.productId)));
    return [...ids];
  }

  /** Called by the checkout before payment: does this basket pass every rule? */
  async preflight(customerId: string, data: any) {
    const ids = this.productIdsFrom(data);
    if (ids.length === 0) return { ok: true, issues: [] };

    const products = await this.productModel.find({ _id: { $in: ids } }).lean();
    const gate = await this.evaluatePharmacyGate(customerId, data, products);
    return { ok: gate.issues.length === 0, issues: gate.issues };
  }

  async create(
    customerId: string,
    data: any,
    req?: any,
    /** Set only by server-side callers. Never derived from the request body. */
    internal?: { trustedUnpaid?: boolean },
  ): Promise<Order> {
    // 'cash' used to be trusted straight from the request body, so any caller could post
    // paymentMethod: 'cash' and be marked paid and confirmed without paying a naira.
    const trustedUnpaid = internal?.trustedUnpaid === true;

    if (data.type === 'custom_errand') {
      const runnerFee = Number(data.runnerFee);

      // Fetch minimum runner fee and commission from admin settings
      const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const minCustomErrandFee = Number(errandSetting?.value?.minCustomErrandFee ?? 300);
      const commissionPercent = Number(errandSetting?.value?.customErrandCommissionPercentage ?? 20);
      const customerFixedFee = Number(errandSetting?.value?.customErrandCustomerFee ?? errandSetting?.value?.convenienceFee ?? 100);
      const safetyBufferPercent = Number(errandSetting?.value?.customErrandSafetyBufferPercentage ?? 10);
      const minSafetyBuffer = Number(errandSetting?.value?.customErrandMinSafetyBuffer ?? 300);

      if (!runnerFee || runnerFee < minCustomErrandFee) {
        throw new BadRequestException(`Runner fee must be at least ₦${minCustomErrandFee}`);
      }

      const itemCost = Number(data.estimatedItemCost) || 0;
      // Option 2: Smart Escrow Buffer (default 10%, min ₦300) to absorb stall price fluctuations
      const itemCostBuffer = data.itemCostBuffer !== undefined && data.itemCostBuffer !== null
        ? Number(data.itemCostBuffer)
        : (itemCost > 0 ? Math.max(minSafetyBuffer, Math.round(itemCost * (safetyBufferPercent / 100))) : 0);

      // Customer pays a fixed platform service fee specially for custom errands
      const serviceFee = customerFixedFee;
      const transferFee = 0;

      // Errand ninja has commission deducted from their negotiated runner fee
      const ninjaCommission = Math.round(runnerFee * (commissionPercent / 100));
      const erranderPayout = Math.max(0, runnerFee - ninjaCommission);
      const erranderShare = erranderPayout;

      // Platform share is the customer fixed fee PLUS the ninja commission
      const platformShare = customerFixedFee + ninjaCommission;

      // Promo Code Logic for Custom Errands
      let customErrandDiscount = 0;
      let appliedPromoCode = '';
      let promoDiscount = 0;

      if (data.promoCode) {
        try {
          const userOrdersCount = await this.orderModel.countDocuments({
            customer: new Types.ObjectId(customerId),
            status: { $nin: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] }
          });
          const orderContext = {
            isGroupOrder: false,
            locationType: 'inside_campus',
            isCustomErrand: true,
            isScheduled: false,
            orderType: 'custom_errand',
          };
          const promo = await this.promoCodesService.validateCode(
            data.promoCode,
            runnerFee + itemCost,
            customerId,
            undefined,
            userOrdersCount,
            orderContext
          );
          let pDiscount = 0;
          const discountTarget = promo.appliesToDeliveryFeeOnly ? runnerFee : (runnerFee + itemCost);
          if (promo.discountType === 'percentage') {
            pDiscount = Math.round(discountTarget * (promo.value / 100));
            if (promo.maxDiscountAmount && pDiscount > promo.maxDiscountAmount) {
              pDiscount = promo.maxDiscountAmount;
            }
          } else {
            pDiscount = promo.value;
          }
          if (pDiscount > discountTarget) pDiscount = discountTarget;
          customErrandDiscount = pDiscount;
          promoDiscount = pDiscount;
          appliedPromoCode = promo.code;
        } catch (e) {
          this.logger.warn(`Promo code invalid on custom errand: ${data.promoCode} - ${e.message}`);
          throw new BadRequestException(
            e?.message || 'That promo code could not be applied. Remove it and try again.',
          );
        }
      }

      // Total is item cost + runner fee + customer fixed service fee - customErrandDiscount
      const total = Math.max(0, itemCost + itemCostBuffer + runnerFee + customerFixedFee - customErrandDiscount);

      // Optional Paystack verification
      let paymentVerified = false;
      if (data.paymentReference) {
        const verification = await this.paystackService.verifyTransaction(data.paymentReference);
        if (verification?.status === 'success' && verification.amount >= total - 5) {
          paymentVerified = true;
        }
      }

      // Campus tenancy: a custom errand has no vendor, so it inherits the
      // ordering student's institution, or request context, or stays unset.
      let institution = data.institution ? this.toObjectId(data.institution) : undefined;
      if (!institution && !data.skipInstitutionFallback && !data.isBarter) {
        institution = await this.resolveOrderInstitution(customerId);
      }
      if (!institution && req && !data.skipInstitutionFallback && !data.isBarter) {
        const resolved = await this.resolveInstitution(req);
        if (resolved) institution = resolved;
      }

      /*
       * A double tap, or a request that retried, used to place the same errand twice: two unpaid orders a minute
       * apart for the same trip. One live errand per customer and description inside a short window.
       */
      const duplicate = await this.orderModel
        .findOne({
          customer: new Types.ObjectId(customerId),
          type: OrderType.CUSTOM_ERRAND,
          status: { $in: [OrderStatus.PENDING, OrderStatus.AWAITING_PAYMENT, OrderStatus.NEGOTIATING] },
          'customDetails.description': data.description,
          'customDetails.dropoffLocation': data.dropoffLocation,
          createdAt: { $gte: new Date(Date.now() - 90 * 1000) },
        })
        .sort({ createdAt: -1 });

      if (duplicate) {
        this.logger.log(`Duplicate custom errand within 90s; returning ${duplicate.orderNumber} instead`);
        return duplicate;
      }

      const order = await this.orderModel.create({
        orderNumber: `EXT-${uuidv4().slice(0, 8).toUpperCase()}`,
        uniqueCode: Math.floor(100000 + Math.random() * 900000).toString(),
        deliveryPin: Math.floor(1000 + Math.random() * 9000).toString(),
        customer: new Types.ObjectId(customerId),
        institution,
        isBarter: !!data.isBarter,
        barterTransactionId: data.barterTransactionId,
        paymentMethod: data.paymentMethod || (data.isBarter ? 'cash' : 'card'),
        type: OrderType.CUSTOM_ERRAND,
        proposedDeliveryFee: data.proposedDeliveryFee || runnerFee,
        customDetails: {
          pickupLocation: data.pickupLocation,
          dropoffLocation: data.dropoffLocation,
          description: data.description,
          attachedImage: data.attachedImage,
          attachedImages: data.attachedImages,
          attachedVoiceNote: data.attachedVoiceNote,
          estimatedItemCost: itemCost,
          itemCostBuffer: itemCostBuffer,
          urgency: data.urgency || 'standard',
        },
        intendedPoolId: data.intendedPoolId,
        intendsToCreatePool: data.intendsToCreatePool || false,
        subtotal: itemCost + itemCostBuffer,
        deliveryFee: runnerFee,
        serviceFee,
        transferFee,
        erranderShare,
        erranderPayout: erranderShare,
        platformShare,
        discount: customErrandDiscount,
        promoCode: appliedPromoCode,
        promoDiscount,
        total,
        paymentStatus: data.isBarter ? PaymentStatus.PAID : (data.paymentReference ? (paymentVerified ? PaymentStatus.PAID : PaymentStatus.PENDING) : PaymentStatus.PENDING),
        paymentReference: data.paymentReference || undefined,
        status: (data.isBarter && data.isNegotiating !== false) ? OrderStatus.NEGOTIATING : ((data.isBarter || paymentVerified || data.paymentMethod === 'cash') ? OrderStatus.PENDING : OrderStatus.NEGOTIATING),
        itemCostDisbursementStatus: itemCost > 0 ? 'pending' : 'not_applicable',
        reconciliationStatus: itemCost > 0 ? 'pending' : 'not_applicable',
        statusHistory: [
          { status: (data.isBarter && data.isNegotiating !== false) ? OrderStatus.NEGOTIATING : ((data.isBarter || paymentVerified || data.paymentMethod === 'cash') ? OrderStatus.PENDING : OrderStatus.NEGOTIATING), timestamp: new Date(), note: 'Custom errand created and awaiting negotiation' },
        ],
      });

      // Record promo redemption for custom errand
      if (appliedPromoCode) {
        this.promoCodesService.recordRedemption({
          code: appliedPromoCode,
          orderId: order._id.toString(),
          customerId: customerId,
          orderTotal: order.total,
          discountAmount: promoDiscount,
        }).catch(e => this.logger.error(`Failed to record promo redemption for custom errand ${order._id}: ${e.message}`));
      }

      // Broadcast immediately if negotiating or paid
      if (paymentVerified || trustedUnpaid || order.status === OrderStatus.NEGOTIATING) {
        // Detached on purpose: the customer should not wait for WhatsApp.
        this.broadcastNewOrderToErranders(order).catch((e) =>
          this.logger.error(`Errand broadcast failed for ${order.orderNumber}: ${e?.message || e}`),
        );
      }

      return order.populate('customer', 'firstName lastName phone avatar');
    }

    // Validate vendor is online and approved
    const vendor = await this.vendorModel.findById(data.vendorId);
    if (!vendor) throw new NotFoundException('Vendor not found');
    if (vendor.status !== VendorStatus.APPROVED) {
      throw new BadRequestException('Vendor is not approved');
    }

    // Exam Mode Conflict Check
    const requestedDate = data.scheduledTime ? new Date(data.scheduledTime) : new Date();
    const conflictDate = await this.examModeService.checkVendorAvailabilityConflict(data.vendorId, requestedDate);

    // Calculate totals from packs or items
    let subtotal = 0;
    let prepaidSubtotal = 0;
    let hasPrepaidItems = false;
    let allProductIds: Types.ObjectId[] = [];

    /*
     * Stock in base units, not packs.
     *
     * A pack of 20 is 20 tablets. Selling five leaves fifteen on the shelf, which is what a real counter does and what a pharmacy counting its
     * stock expects. Legacy rows that only have stockQuantity are converted on the first sale rather than migrated in a batch, so nothing has to
     * be run against the database before this goes live.
     */
    const consumeStock = async (itemsForStock: any[]) => {
      const pharmacy = String((vendor as any).category || '').toLowerCase() === 'pharmacy';
      if (!pharmacy) return;

      for (const item of itemsForStock) {
        const productId = item.productId || item.product;
        const pData: any = productMap[String(productId)];
        if (!pData) continue;

        const variantLabel = String(item.variant || '').trim();
        if (variantLabel && Array.isArray(pData.variants) && pData.variants.length) {
          const variant = pData.variants.find((v: any) => String(v.label) === variantLabel);
          if (!variant) continue;

          const perPackV = Math.max(1, Number(pData.unitsPerPack) || 1);
          const qtyV = Math.max(1, Number(item.quantity) || 1);
          const unitV = String(item.unit || pData.saleUnit || 'pack');
          const soldUnits = unitV === 'pack' ? qtyV * perPackV : qtyV;
          const available = variant.stockUnits;

          if (available === null || available === undefined) continue; // untracked variant
          if (available < 0) continue; // unlimited

          const movedVariant = await this.productModel.updateOne(
            { _id: pData._id, variants: { $elemMatch: { label: variantLabel, stockUnits: { $gte: soldUnits } } } },
            { $inc: { 'variants.$.stockUnits': -soldUnits } },
          ).catch(() => undefined);

          if (movedVariant?.modifiedCount) {
            // Append-only: the sale leaves a trail, which is what makes a later discrepancy explainable.
            await (this.productModel.db as any).collection('stockmovements').insertOne({
              vendor: pData.vendor,
              product: pData._id,
              productName: pData.name,
              variant: variantLabel,
              delta: -soldUnits,
              before: Number(available),
              after: Number(available) - soldUnits,
              reason: 'sale',
              orderId: String((data as any)._id || ''),
              createdAt: new Date(),
              updatedAt: new Date(),
            }).catch(() => undefined);
          }
          continue;
        }

        const unit = String(item.unit || pData.saleUnit || 'pack');
        const perPack = Math.max(1, Number(pData.unitsPerPack) || 1);
        const quantity = Math.max(1, Number(item.quantity) || 1);
        const unitsSold = unit === 'pack' ? quantity * perPack : quantity;

        const legacyPacks = Number(pData.stockQuantity);
        const knownUnits = pData.stockUnits;

        // Legacy: no base-unit figure yet. Convert the shelf once, using the packs that were counted.
        if (knownUnits === null || knownUnits === undefined) {
          if (legacyPacks < 0) continue; // unlimited
          const startingUnits = Math.max(0, legacyPacks * perPack);
          const converted = await this.productModel.updateOne(
            { _id: pData._id, $or: [{ stockUnits: null }, { stockUnits: { $exists: false } }] },
            { $set: { stockUnits: Math.max(0, startingUnits), stockQuantity: Math.floor(Math.max(0, startingUnits) / perPack) } },
          );
          if (!converted.modifiedCount) continue; // another sale converted it first; that sale deducted
          await this.productModel.updateOne(
            { _id: pData._id, stockUnits: { $gte: unitsSold } },
            { $inc: { stockUnits: -unitsSold } },
          );
          continue;
        }

        if (knownUnits < 0) continue; // unlimited

        const updated = await this.productModel.updateOne(
          { _id: pData._id, stockUnits: { $gte: unitsSold } },
          { $inc: { stockUnits: -unitsSold } },
        );

        if (updated.modifiedCount) {
          await (this.productModel.db as any).collection('stockmovements').insertOne({
            vendor: pData.vendor,
            product: pData._id,
            productName: pData.name,
            delta: -unitsSold,
            before: knownUnits,
            after: knownUnits - unitsSold,
            reason: 'sale',
            orderId: String((data as any)._id || ''),
            createdAt: new Date(),
            updatedAt: new Date(),
          }).catch(() => undefined);

          // Keep the pack count honest for anything still reading stockQuantity.
          await this.productModel.updateOne(
            { _id: pData._id },
            { $set: { stockQuantity: Math.floor(Math.max(0, knownUnits - unitsSold) / perPack) } },
          );
          if (unit !== 'pack') {
            await this.productModel.updateOne({ _id: pData._id }, { $inc: { packsOpened: 1 } }).catch(() => undefined);
          }
        }
      }
    };

    if (data.packs && data.packs.length > 0) {
      data.packs.forEach((pack: any) => {
        pack.items.forEach((item: any) => {
          if (item.productId || item.product) {
            allProductIds.push(new Types.ObjectId(item.productId || item.product));
          }
        });
      });
    } else if (data.items) {
      allProductIds = data.items.map((i: any) => new Types.ObjectId(i.productId || i.product));
    }

    const allProducts = await this.productModel.find({ _id: { $in: allProductIds } }).lean();
    const allMenuItems = await this.menuItemModel.find({ _id: { $in: allProductIds } }).lean();
    const allMenuPacks = await this.menuPackModel.find({ _id: { $in: allProductIds } }).lean();

    const productMap = [...allProducts, ...allMenuItems, ...allMenuPacks].reduce((acc, p) => {
      acc[p._id.toString()] = p;
      return acc;
    }, {} as Record<string, any>);

    /*
     * Discretion is decided from the products, not the client.
     *
     * A basket holding emergency contraception, PEP, an STI test or a mental-health medicine is summarised without item names in every
     * notification, WhatsApp message and rider note. The customer can ask for discretion on any order; they cannot ask for it off one
     * that contains a sensitive item.
     */
    /*
     * A pharmacy may refuse to count out one tablet. The minimum is the pharmacy's, not ours: counting five is reasonable, counting one costs the
     * counter more than it earns. Checked here so a client cannot bypass it.
     */
    /*
     * The chosen strength belongs in the line, not in a side field.
     *
     * Every downstream surface — pharmacist review, rider note, WhatsApp, receipt, admin — renders `name`. Appending the variant here means none of them can
     * silently drop it, and a pharmacist never dispenses 250mg for an order that said 500mg.
     */
    const stampVariant = (items: any[]) => {
      items.forEach((item: any) => {
        const label = String(item?.variant || '').trim();
        if (label && !String(item.name || '').includes(label)) {
          item.name = `${String(item.name || 'Medicine').replace(/\s*[—-]\s*$/, '')} — ${label}`;
        }
      });
      return items;
    };
    (data.packs || []).forEach((pack: any) => stampVariant(pack.items || []));
    stampVariant(data.items || []);

    const basketItems = (data.packs || []).flatMap((pack: any) => pack.items || []);
    const looseLines = (basketItems.length ? basketItems : (data.items || []))
      .filter((item: any) => String(item.unit || 'pack') !== 'pack');

    for (const line of looseLines) {
      const pData: any = productMap[String(line.productId || line.product)];
      if (!pData) continue;
      const minimum = Math.max(1, Number(pData.minLooseQty) || 1);
      if (Number(line.quantity) < minimum) {
        const unit = String(pData.looseUnitLabel || pData.saleUnit || 'unit');
        throw new BadRequestException(`${pData.name} is sold loose in multiples of ${minimum} ${unit}s at this pharmacy.`);
      }
    }

    const basketHasSensitive = [...allProducts, ...allMenuItems].some((p: any) => p.isSensitive === true);
    if (basketHasSensitive) {
      (data as any).isDiscreet = true;
    }
    (data as any).isDiscreet = (data as any).isDiscreet === true || basketHasSensitive;

    // ─── Pharmacy gate ────────────────────────────────────────────────
    // A prescription-only medicine cannot be ordered like a sandwich. This refuses the order
    // before any payment is taken, and names what is missing so the customer can act.
    const requiresRx = [...allProducts, ...allMenuItems].filter(
      (p: any) => (p as any).requiresPrescription === true || (p as any).prescriptionType === 'pom' || (p as any).prescriptionType === 'controlled',
    );

    if (requiresRx.length > 0) {
      const hasPrescription =
        Boolean((data as any).prescriptionReference) ||
        Boolean((data as any).prescriptionImage) ||
        Boolean(((data as any).prescriptionImages || []).length);

      if (!hasPrescription) {
        throw new BadRequestException(
          `${requiresRx[0].name} needs a prescription. Upload a photo of it, or ask the pharmacy to review it in chat, before placing this order.`,
        );
      }

      // A prescription was supplied, so the order may proceed — but it is held until a pharmacist
      // clears it. The rider must not be able to collect a medicine nobody has verified.
      data.pharmacistReview = { status: 'pending' };
      data.prescriptionImage = (data as any).prescriptionImage || '';
      data.prescriptionReference = (data as any).prescriptionReference || '';

      // Controlled drugs need a named recipient, not just a prescription: someone has to hand
      // over to a person, and the record has to say who.
      const controlled = requiresRx.filter((p: any) => p.prescriptionType === 'controlled');
      if (controlled.length > 0 && !(data as any).recipientIdNumber) {
        throw new BadRequestException(
          `${controlled[0].name} requires ID on handover. Add the recipient's ID number so the rider can verify who receives it.`,
        );
      }

      // Age-gated stock. The customer's date of birth is on their profile; without one we cannot
      // verify, so we refuse rather than guess.
      const ageGated = [...allProducts, ...allMenuItems].filter((p: any) => Number(p.minimumAge) > 0);
      if (ageGated.length > 0) {
        const customer = await this.userModel.findById(customerId).select('dateOfBirth').lean().exec();
        const dob = (customer as any)?.dateOfBirth;
        if (!dob) {
          throw new BadRequestException(
            `${(ageGated[0] as any).name} is age restricted. Add your date of birth to your profile so we can confirm you are old enough.`,
          );
        }
        const age = Math.floor((Date.now() - new Date(dob).getTime()) / (365.25 * 24 * 60 * 60 * 1000));
        if (age < Number((ageGated[0] as any).minimumAge)) {
          throw new BadRequestException(
            `${(ageGated[0] as any).name} can only be sold to customers aged ${(ageGated[0] as any).minimumAge} or over.`,
          );
        }
      }

      // Cold-chain stock needs a rider who can keep it cold; record the requirement on the order.
      const coldChainItems = [...allProducts, ...allMenuItems].filter((p: any) => (p as any).isColdChain === true);
      if (coldChainItems.length > 0) {
        (data as any).requiresColdChain = true;
      }

      // Expired stock must not leave the counter, whatever the customer uploaded.
      const expired = allProducts.filter((p: any) => p.expiryDate && new Date(p.expiryDate) < new Date());
      if (expired.length > 0) {
        throw new BadRequestException(
          `${expired[0].name} has passed its expiry date and cannot be dispensed. The pharmacy has been notified.`,
        );
      }
    }

    if (data.packs && data.packs.length > 0) {
      subtotal = data.packs.reduce((packSum: number, pack: any) =>
        packSum + pack.items.reduce((itemSum: number, item: any) => {
          const itemTotal = (item.subtotal || item.price * item.quantity);
          const pData = productMap[(item.productId || item.product)?.toString()];
          if (pData?.isPrepaidByPlatform) {
            prepaidSubtotal += itemTotal;
            hasPrepaidItems = true;
          }
          return itemSum + itemTotal;
        }, 0),
        0,
      );
    } else if (data.items) {
      subtotal = data.items.reduce(
        (sum: number, item: any) => {
          const pData = productMap[(item.productId || item.product)?.toString()];
          item.image = pData?.image || pData?.images?.[0];

          // Recompute from price and quantity instead of trusting the client's subtotal.
          //
          // This line used to read `item.subtotal` verbatim, so any client sending a stale or
          // edited figure wrote it straight into the order. Four orders in production have a
          // subtotal that does not match their own items — one of them negative — and the
          // customer was charged ₦400 less than the goods cost.
          const qty = Number(item.quantity) || 0;
          const unit = Number(item.price) || 0;
          const computed = unit * qty;
          const itemTotal = Math.max(0, Number.isFinite(computed) && computed > 0 ? computed : Number(item.subtotal) || 0);

          if (pData?.isPrepaidByPlatform) {
            prepaidSubtotal += itemTotal;
            hasPrepaidItems = true;
          }
          return sum + itemTotal;
        },
        0,
      );
    }

    if (data.deliveryOption === 'pickup') {
      throw new BadRequestException('Self pickup is no longer supported.');
    }
    const deliveryOption = data.deliveryOption || 'use_an_errander';
    const deliveryMode = data.deliveryMode || 'room_delivery';
    let deliveryFee = 0;

    // Fetch delivery pricing config from admin system settings
    const deliveryFeesConfig = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
    const roomDeliveryFee = deliveryFeesConfig?.value?.roomDeliveryFee ?? 350;
    const dropoffServiceFee = deliveryFeesConfig?.value?.dropoffServiceFee ?? 300;

    if (deliveryOption === 'use_an_errander') {
      if (deliveryMode === 'dropoff_service') {
        deliveryFee = dropoffServiceFee;
      } else {
        deliveryFee = roomDeliveryFee;
      }
    } else if (deliveryOption === 'batch_run') {
      deliveryFee = 150;
    }

    // Apply Campus Prime logic
    const userForPrime = await this.userModel.findById(customerId);
    if (userForPrime?.campusPrimeActive && userForPrime.campusPrimeExpiry && userForPrime.campusPrimeExpiry > new Date()) {
      deliveryFee = 0;
    }

    // Move discount, promoDiscount, appliedPromoCode declarations here so they are available early
    let discount = 0;
    let promoDiscount = 0;
    let appliedPromoCode: string | null = null;

    const campaignSetting = await this.settingModel.findOne({ key: 'exam_brethren_campaign' }).exec();
    const isExamBrethrenActive = campaignSetting?.value?.isActive || false;

    let groupDiscount = 0;
    if (data.groupId || data.isGroupOrder) {
      const groupOrdersCount = await this.orderModel.countDocuments({ groupId: data.groupId });
      if (groupOrdersCount > 0) {
        groupDiscount = Math.round(deliveryFee * 0.3);
        deliveryFee -= groupDiscount;
      }

      if (isExamBrethrenActive) {
        // Brethren Split: 10% off subtotal for group orders
        const splitDiscount = Math.round(subtotal * 0.10);
        discount += splitDiscount;
      }
    }

    // Dorm Delivery (Social Savings) logic
    if (data.isDormDelivery) {
      const fifteenMinsAgo = new Date(Date.now() - 15 * 60 * 1000);
      const hostOrder = await this.orderModel.findOne({
        deliveryAddress: data.deliveryAddress || data.specificAddress,
        createdAt: { $gte: fifteenMinsAgo },
        status: { $in: [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PREPARING] }
      });
      if (hostOrder) {
        // Shared delivery: 50% discount
        groupDiscount += Math.round(deliveryFee * 0.5);
        deliveryFee = Math.max(0, deliveryFee - Math.round(deliveryFee * 0.5));
      }
    }

    // Mystery Box logic
    let mysteryProduct: any = null;
    if (data.isMysteryBox) {
      const highValueProducts = await this.productModel.find({
        vendor: new Types.ObjectId(data.vendorId),
        price: { $gt: 1200 },
        isAvailable: true
      });

      if (highValueProducts.length > 0) {
        mysteryProduct = highValueProducts[Math.floor(Math.random() * highValueProducts.length)];
        subtotal = 800; // Fixed price for Mystery Box
      } else {
        // Fallback to normal if no high value products found
        data.isMysteryBox = false;
      }
    }

    const defaultServiceFee = Number(deliveryFeesConfig?.value?.convenienceFee ?? deliveryFeesConfig?.value?.platformFee ?? 50);
    const serviceFee = data.serviceFee !== undefined && data.serviceFee !== null ? Number(data.serviceFee) : defaultServiceFee;
    const platformProcessingFee = data.platformProcessingFee !== undefined && data.platformProcessingFee !== null
      ? Number(data.platformProcessingFee)
      : Number(deliveryFeesConfig?.value?.platformProcessingFee ?? 0);

    // Batch Delivery logic for delivery fee or grouping
    const isBatchActive = await this.batchDeliveryService.isWindowActive();

    /*
     * Packaging is the vendor's own choice, not a platform constant.
     *
     * The cart sends the pack the customer picked; the vendor's pack list is the authority on its price, so the stored name and amount come from there rather than from the
     * client. One pack per store — summing per internal group charged a two-group cart twice for one container.
     */
    let packagingFee = 0;
    let selectedPackData: { name: string; price: number } | null = null;

    const allItems = (data.packs && data.packs.length)
      ? data.packs.flatMap((pack: any) => pack.items || [])
      : (data.items || []);
    const feeIncluded = allItems.some((item: any) => {
      const pData = productMap[(item.productId || item.product)?.toString()];
      return pData?.isPackagingFeeIncluded === true;
    });

    const vendorPacks: any[] = Array.isArray((vendor as any).packs) ? (vendor as any).packs.filter((p: any) => p && p.isActive !== false) : [];
    const requestedPack = data.selectedPack && data.selectedPack.name
      ? vendorPacks.find((p: any) => String(p.name) === String(data.selectedPack.name))
      : null;
    const pack = requestedPack || vendorPacks[0] || null;

    if (!feeIncluded) {
      if (pack) {
        packagingFee = Number(pack.price) || 0;
        selectedPackData = { name: String(pack.name), price: packagingFee };
      } else {
        packagingFee = Number((vendor as any).packagingFee) || 0;
      }
    }

    /*
     * A pharmacy sells sealed manufacturer packs. There is no container to charge for, and the fee was being added from the
     * vendor's default packaging value — the admin then showed "Food Pack / Container Packaging ₦300" against a medicine order,
     * so the customer paid ₦300 more than the store and the rider were told about.
     */
    const vendorIsPharmacy =
      String((vendor as any).category || '').toLowerCase() === 'pharmacy' ||
      String((vendor as any).vendorType || '').toLowerCase() === 'pharmacy';
    if (vendorIsPharmacy) {
      packagingFee = 0;
      selectedPackData = null;
    }

    // Fetch custom errand settings to get commission flat fee for delivery
    const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
    // Standard marketplace delivery takes a commission flat fee from the delivery fee.
    // If admin configured commissionFlatFee (e.g. 0), honor it! Cap commission at ₦50 so rider earnings are never unfairly cut.
    const rawCommissionFlatFee = deliveryFeesConfig?.value?.commissionFlatFee ?? errandSetting?.value?.commissionFlatFee;
    const commissionFlatFee = (rawCommissionFlatFee !== undefined && rawCommissionFlatFee !== null && !isNaN(Number(rawCommissionFlatFee)))
      ? Math.max(0, Math.min(Number(rawCommissionFlatFee), 50))
      : 0;
    const deliveryCommission = commissionFlatFee;

    // Save errander payout (delivery fee minus platform commission)
    // If campus prime made deliveryFee 0, errander still receives standard payout (roomDeliveryFee - deliveryCommission)
    const effectiveDeliveryFee = (deliveryFee === 0 && userForPrime?.campusPrimeActive)
      ? (deliveryMode === 'dropoff_service' ? dropoffServiceFee : roomDeliveryFee)
      : deliveryFee;
    let erranderPayout = Math.max(0, effectiveDeliveryFee - deliveryCommission);

    // Hard floor guarantee: if delivery commission is 0, errander gets 100% of delivery fee.
    // Standard room delivery (>= ₦300 delivery fee) ALWAYS yields at least ₦300 errander payout when delivery fee >= 300.
    if (commissionFlatFee === 0) {
      erranderPayout = effectiveDeliveryFee;
    } else if (effectiveDeliveryFee >= 300 && erranderPayout < Math.min(effectiveDeliveryFee, 300)) {
      erranderPayout = Math.min(effectiveDeliveryFee, 300);
    }

    const actualDeliveryCommission = effectiveDeliveryFee - erranderPayout;

    // Calculate platform share (service fee + platform processing fee + delivery commission + food markup + vendor commission)
    const markupPct = errandSetting?.value?.foodMarkupPercentage ?? 0;
    const MARKUP_FACTOR = 1 + (markupPct / 100);
    const foodMarkup = subtotal - Math.round(subtotal / MARKUP_FACTOR);

    // Vendor Commission / Platform Service Fee % (deducted from vendor food subtotal)
    const serviceFeePct = Number(errandSetting?.value?.platformServiceFeePercentage ?? 0);
    const vendorSubtotal = Math.round(subtotal / MARKUP_FACTOR);
    const vendorCommission = serviceFeePct > 0 ? Math.round(vendorSubtotal * (serviceFeePct / 100)) : 0;

    let platformShare = serviceFee + platformProcessingFee + actualDeliveryCommission + foodMarkup + vendorCommission;

    // Calculate vendor share (vendor subtotal - vendor commission + packaging fee)
    const prepaidVendorSubtotal = Math.round(prepaidSubtotal / MARKUP_FACTOR);

    const platformBuys = String((vendor as any).fulfillmentMode || 'vendor') === 'platform_buys';
    let vendorShare = platformBuys ? 0 : Math.max(0, vendorSubtotal - vendorCommission - prepaidVendorSubtotal);
    platformShare += prepaidVendorSubtotal; // Platform intercepts prepaid food subtotal

    // Platform intercepts packaging fee if there are prepaid items (promo logic)
    if (hasPrepaidItems) {
      platformShare += packagingFee;
    } else {
      vendorShare += packagingFee;
    }

    // ── Vendor-Level Prepaid Promo (e.g. "pick anything worth ₦2000") ──
    let isVendorPrepaidPromo = false;
    if (
      vendor.prepaidPromo &&
      vendor.prepaidPromo.enabled &&
      vendor.prepaidPromo.maxOrders > 0 &&
      vendor.prepaidPromo.usedOrders < vendor.prepaidPromo.maxOrders
    ) {
      isVendorPrepaidPromo = true;
      // Route ALL vendor revenue (subtotal + packaging) to platform
      platformShare += vendorShare; // absorb whatever vendor would have gotten
      vendorShare = 0;

      // Increment the used counter atomically
      await this.vendorModel.findByIdAndUpdate(vendor._id, {
        $inc: { 'prepaidPromo.usedOrders': 1 },
      });
    }

    // Exam Night Owl Free Delivery (10 PM - 2 AM)
    if (isExamBrethrenActive) {
      const currentHour = new Date().getHours();
      if (currentHour >= 22 || currentHour < 2) {
        if (deliveryFee > 0) {
          discount += deliveryFee;
          deliveryFee = 0;
        }
      }
    }

    // Birthday Discount Logic
    let isBirthdayDiscount = false;
    const user = await this.userModel.findById(customerId);

    if (user && user.dateOfBirth) {
      const today = new Date();
      const dob = new Date(user.dateOfBirth);
      // Check if month and day match
      if (today.getMonth() === dob.getMonth() && today.getDate() === dob.getDate()) {
        isBirthdayDiscount = true;
        // 100% Free delivery
        discount += deliveryFee;
        deliveryFee = 0;
        // 10% off subtotal
        const subtotalDiscount = Math.round(subtotal * 0.10);
        discount += subtotalDiscount;
        // Fix: Do not subtract from subtotal here since discount is subtracted from total later
      }
    }

    // Gamified Streaks: Free Delivery Token Usage
    if (data.useFreeDeliveryToken && user && user.freeDeliveryTokens > 0 && deliveryFee > 0) {
      discount += deliveryFee;
      deliveryFee = 0;
      user.freeDeliveryTokens -= 1;
      await user.save();
    }

    // Promo Code Logic
    if (data.promoCode) {
      try {
        const userOrdersCount = await this.orderModel.countDocuments({
          customer: new Types.ObjectId(customerId),
          status: { $nin: [OrderStatus.CANCELLED, OrderStatus.REFUNDED] },
        });

        const orderContext = {
          isGroupOrder: Boolean(data.isGroupOrder || !!data.groupId),
          locationType: data.locationType || 'inside_campus',
          isCustomErrand: Boolean(data.type === 'custom_errand' || data.orderType === 'custom_errand'),
          isScheduled: Boolean(data.isPreOrder || !!data.scheduledDate || !!data.scheduledTime),
          isPreOrder: Boolean(data.isPreOrder),
          orderType: data.orderType || (data.type === 'custom_errand' ? 'custom_errand' : 'marketplace'),
        };

        const resolvedVendorId = vendor?._id?.toString() || data.vendorId?.toString() || data.vendor?.toString();

        const promo = await this.promoCodesService.validateCode(
          data.promoCode,
          subtotal,
          customerId,
          resolvedVendorId,
          userOrdersCount,
          orderContext
        );

        let pDiscount = 0;
        const discountTarget = promo.appliesToDeliveryFeeOnly ? deliveryFee : subtotal;

        if (promo.discountType === 'percentage') {
          pDiscount = Math.round(discountTarget * (promo.value / 100));
          if (promo.maxDiscountAmount && pDiscount > promo.maxDiscountAmount) {
            pDiscount = promo.maxDiscountAmount;
          }
        } else {
          pDiscount = promo.value;
        }

        // Ensure discount doesn't exceed the target amount
        if (pDiscount > discountTarget) {
          pDiscount = discountTarget;
        }

        if (promo.appliesToDeliveryFeeOnly) {
          deliveryFee -= pDiscount;
          promoDiscount = pDiscount; // Only track for display
        } else {
          discount += pDiscount;
          promoDiscount = pDiscount;
        }

        appliedPromoCode = promo.code;
      } catch (e) {
        // Tell the customer instead of quietly charging full price.
        //
        // This used to swallow the reason, so someone whose code had expired saw the order
        // go through at full price with no explanation — and reported the promo as broken.
        this.logger.warn(`Invalid promo code applied: ${data.promoCode} - ${e.message}`);
        throw new BadRequestException(
          e?.message || 'That promo code could not be applied. Remove it and try again.',
        );
      }
    }

    // Combo Promo Discount
    let isPrepaidPromoApplied = false;
    if (vendor && vendor.prepaidPromo && vendor.prepaidPromo.enabled) {
      if (vendor.prepaidPromo.usedOrders < vendor.prepaidPromo.maxOrders) {
        if (subtotal >= vendor.prepaidPromo.budgetPerOrder) {
          discount += (vendor.prepaidPromo && vendor.prepaidPromo.discountValue) ? vendor.prepaidPromo.discountValue : 1000;
          isPrepaidPromoApplied = true;
          // Note: usedOrders is strictly incremented via the atomic update at the top of the function
        }
      }
    }

    // If the promo is explicitly disabled, do not apply any fallback legacy logic
    if (vendor && vendor.prepaidPromo && vendor.prepaidPromo.enabled === false) {
      // explicitly disabled, do not apply promo
    } else if (!isPrepaidPromoApplied && vendor && (vendor.storeName.toLowerCase().includes('iyabo') || vendor.storeName.toLowerCase().includes('hvip') || vendor.storeName.toLowerCase().includes('waris') || vendor.storeName.toLowerCase().includes('chijioke'))) {
      if (vendor.storeName.toLowerCase().includes('waris')) {
        if (subtotal >= 2000) {
          discount += (vendor.prepaidPromo && vendor.prepaidPromo.discountValue) ? vendor.prepaidPromo.discountValue : 1000;
        }
      } else {
        let isCombo = false;

        // Check packs
        if (data.packs) {
          for (const pack of data.packs) {
            if (pack.name?.toLowerCase().includes('combo') || pack.packType === 'combo') isCombo = true;
            for (const item of (pack.items || [])) {
              if (item.name?.toLowerCase().includes('combo')) isCombo = true;
              if (item.product) {
                const p = await this.productModel.findById(item.product);
                if (p && (p as any).isPrepaidByPlatform) isCombo = true;
              }
            }
          }
        }

        // Check menu items
        if (data.items) {
          for (const item of data.items) {
            if (item.name?.toLowerCase().includes('combo')) isCombo = true;
            if (item.menuItem) {
              const mi = await this.menuItemModel.findById(item.menuItem);
              if (mi && mi.isPrepaidByPlatform) isCombo = true;
            }
          }
        }

        if (isCombo) {
          discount += (vendor.prepaidPromo && vendor.prepaidPromo.discountValue) ? vendor.prepaidPromo.discountValue : 1000;
        }
      }
    }

    /*
     * Hosted stores have no vendor commission to earn from, so the platform's cut is its own configured fee. Read at order time — the admin can change it without a deploy.
     */
    let hostedStoreFee = 0;
    if (platformBuys) {
      const hostedSetting = await this.settingModel.findOne({ key: 'custom_errand' }).lean().exec();
      const hostedValue = (hostedSetting as any)?.value || {};
      const feeType = hostedValue.hostedStoreFeeType === 'percentage' ? 'percentage' : 'flat';
      const feeValue = Math.max(0, Number(hostedValue.hostedStoreFeeValue ?? 300) || 0);
      hostedStoreFee = feeType === 'percentage'
        ? Math.round((subtotal * Math.min(100, feeValue)) / 100)
        : feeValue;
      platformShare += hostedStoreFee;

      // The ninja's errand fee never goes below the configured base; it can be negotiated upward only.
      const baseErrandFee = Math.max(0, Number(hostedValue.hostedBaseErrandFee ?? 500) || 0);
      if (deliveryFee < baseErrandFee) deliveryFee = baseErrandFee;
    }

    const total = subtotal + deliveryFee + serviceFee + packagingFee + platformProcessingFee - discount + hostedStoreFee;

    // Optional Paystack verification if reference is passed (e.g., from some legacy flows)
    let paymentVerified = false;
    if (data.paymentReference && !trustedUnpaid && !data.paymentReference.startsWith('WALLET_') && !data.paymentReference.startsWith('GROUP-') && !data.paymentReference.startsWith('TEST_')) {
      try {
        const verification = await this.paystackService.verifyTransaction(data.paymentReference);
        if (verification?.status === 'success' && verification.amount >= total - 5) {
          paymentVerified = true;
        }
      } catch (err: any) {
        this.logger.warn(`Paystack verification skipped or failed for reference ${data.paymentReference}: ${err.message}`);
      }
    }

    // Build items from packs for backward compatibility
    let flatItems = data.packs
      ? data.packs.flatMap((pack: any) => pack.items.map((item: any) => ({
        product: item.productId || item.product,
        name: item.name,
        price: item.price,
        quantity: item.quantity,
        customizations: item.customizations || [],
        subtotal: item.subtotal || item.price * item.quantity,
      })))
      : data.items || [];

    // Overwrite items if Mystery Box
    if (data.isMysteryBox && mysteryProduct) {
      flatItems = [{
        product: mysteryProduct._id,
        name: `Mystery Box: ${mysteryProduct.name}`,
        price: mysteryProduct.price,
        quantity: 1,
        customizations: [],
        subtotal: 800,
      }];
    }

    // Campus tenancy: prefer the ordering student's institution; if they have
    // none, derive it from the vendor being ordered from (the vendor's
    // institution is authoritative for that order). Never invented.
    const institution = await this.resolveOrderInstitution(customerId, vendor, user);

    const order = await this.orderModel.create({
      orderNumber: `ERR-${uuidv4().slice(0, 8).toUpperCase()}`,
      uniqueCode: Math.floor(100000 + Math.random() * 900000).toString(),
      deliveryPin: Math.floor(1000 + Math.random() * 9000).toString(),
      customer: new Types.ObjectId(customerId),
      vendor: new Types.ObjectId(data.vendorId),
      institution,
      items: flatItems,
      packs: data.packs || [],
      selectedPack: selectedPackData,
      subtotal,
      deliveryFee,
      erranderPayout,
      platformShare,
      vendorShare,
      platformBuys,
      storeCostReserve: platformBuys ? Math.max(0, Number(subtotal) || 0) : 0,
      hostedStoreFee,
      foodMarkupPercentage: markupPct,
      serviceFee,
      platformProcessingFee,
      packagingFee,

      paymentMethod: data.paymentMethod,
      orderType: data.orderType || OrderType.MARKETPLACE,
      isGroupOrder: data.isGroupOrder || false,
      isDormDelivery: data.isDormDelivery || false,
      groupId: data.groupId,
      isMysteryBox: data.isMysteryBox || false,
      mysteryProduct,
      discount,
      promoCode: appliedPromoCode,
      promoDiscount,
      isBirthdayDiscount,
      total,
      weight: data.weight || 1,
      deliveryOption,
      recipientName: data.recipientName || '',
      recipientPhone: data.recipientPhone || '',
      specificAddress: data.specificAddress || '',
      groupDiscount,
      deliveryAddress: data.deliveryAddress || data.specificAddress || '',
      deliveryLocation: data.deliveryLocation,
      deliveryNotes: data.deliveryNotes,
      paymentStatus: (paymentVerified || trustedUnpaid) ? PaymentStatus.PAID : PaymentStatus.PENDING,
      paymentReference: data.paymentReference,
      locationType: data.locationType || LocationType.INSIDE_CAMPUS,
      proposedDeliveryFee: (data.locationType === LocationType.OUTSIDE_CAMPUS || data.locationType === LocationType.CAMPUS_ENVIRONS) ? Number(data.proposedDeliveryFee) : undefined,
      prescriptionImage: data.prescriptionImage || '',
      prescriptionReference: data.prescriptionReference || '',
      pharmacistReview: data.pharmacistReview || { status: 'not_required' },
      requiresColdChain: Boolean(data.requiresColdChain),
      status: (data.locationType === LocationType.OUTSIDE_CAMPUS || data.locationType === LocationType.CAMPUS_ENVIRONS)
        ? OrderStatus.NEGOTIATING
        : (paymentVerified || trustedUnpaid)
          ? (data.isPreOrder ? OrderStatus.SCHEDULED : OrderStatus.CONFIRMED)
          : OrderStatus.PENDING,
      statusHistory: [
        {
          status: (data.locationType === LocationType.OUTSIDE_CAMPUS || data.locationType === LocationType.CAMPUS_ENVIRONS)
            ? OrderStatus.NEGOTIATING
            : (paymentVerified || trustedUnpaid)
              ? (data.isPreOrder ? OrderStatus.SCHEDULED : OrderStatus.CONFIRMED)
              : OrderStatus.PENDING,
          timestamp: new Date(),
          note: (data.locationType === LocationType.OUTSIDE_CAMPUS || data.locationType === LocationType.CAMPUS_ENVIRONS) ? 'Negotiating with riders' : (paymentVerified || trustedUnpaid)
            ? (data.isPreOrder ? 'Order scheduled for a later time' : 'Order placed and payment confirmed')
            : 'Order placed, awaiting payment'
        },
      ],
      isPreOrder: data.isPreOrder || false,
      scheduledTime: data.scheduledDate || data.scheduledTime || null, // Capture exact time
      scheduledDate: data.scheduledDate || '',
      vendorNote: data.vendorNote || '',
    });

    // Record Promo Code Redemption & Affiliate Referral Rewards
    if (appliedPromoCode) {
      this.promoCodesService.recordRedemption({
        code: appliedPromoCode,
        orderId: order._id.toString(),
        customerId: customerId,
        orderTotal: order.total,
        discountAmount: promoDiscount,
      }).catch(e => this.logger.error(`Failed to record promo redemption for order ${order._id}: ${e.message}`));
    }

    // Reward for Clear Instructions (Compliance)
    if (order.deliveryNotes || order.deliveryLocation) {
      await this.rewardsService.updateUserStats(customerId, { clearInstructions: true });
      await this.rewardsService.addPoints(customerId, 10, 'Bonus mapping: Clear delivery instructions provided');
    }

    // Cache order for real-time updates
    await this.redisService.setJSON(
      `order:${order._id}`,
      { status: order.status, vendorId: data.vendorId },
      3600,
    );

    // Schedule background jobs
    if (order.isPreOrder && order.scheduledTime) {
      const delay = new Date(order.scheduledTime).getTime() - Date.now() - 30 * 60000; // 30 mins before
      if (delay > 0) {
        await this.orderQueue.add('processPreOrder', { orderId: order._id }, { delay });
      }
    }

    // Schedule timeout check (e.g. 5 mins)
    await this.orderQueue.add('orderTimeout', { orderId: order._id }, { delay: 300000 });

    // Trigger Vendor Notification Cascade & Fetch for later use
    const populatedVendor = await this.vendorModel.findById(data.vendorId).populate('owner');

    // Process vendor payout immediately only if paid
    if (order.paymentStatus === PaymentStatus.PAID) {

      // Exam Mode: Handle conflict or proceed normally
      if (conflictDate) {
        // Order placed during an unavailable window
        order.status = OrderStatus.PENDING; // Keep it pending until resolved
        await order.save();

        this.logger.log(`Order ${order.orderNumber} intercepted for Exam Mode. Auto-suggesting reschedule to ${conflictDate}.`);
        await this.examModeService.createRescheduleRequest(
          order._id.toString(),
          data.vendorId,
          customerId,
          requestedDate,
          conflictDate
        );
      } else {
        // Always broadcast since payment is guaranteed
        await this.broadcastNewOrderToErranders(order);

        if (populatedVendor) {
          // Fire-and-forget cascade
          this.notificationsService.notifyVendor(populatedVendor, order).catch(e => {
            this.logger.error(`Vendor notification cascade failed: ${e.message}`);
          });
        }
      }
    } else if (order.status === OrderStatus.NEGOTIATING) {
      // Outside campus: Broadcast to erranders for negotiation but DON'T notify vendor yet
      // Vendor notification will happen after negotiation + payment is complete
      await this.broadcastNewOrderToErranders(order);
      this.logger.log(`NEGOTIATING order ${order.orderNumber} broadcasted to erranders for bidding (vendor NOT notified yet).`);
    }

    if (order.customer && (order.customer as any).email) {
      if (order.paymentStatus === PaymentStatus.PAID) {
        this.emailService.sendPaymentReceipt(
          (order.customer as any).email,
          order.total,
          order.orderNumber,
          (order as any).paymentMethod || 'card',
        );
        this.emailService.sendOrderConfirmation(
          (order.customer as any).email,
          order,
        );
      }
    }

    // ─── WhatsApp Order Dispatch via Evolution API ────────────────
    if (order.paymentStatus === PaymentStatus.PAID || order.status === OrderStatus.CONFIRMED || order.type === 'custom_errand') {
      // 1. Notify Customer on WhatsApp with Order Placed / Received Template
      this.notificationsService.sendOrderWhatsApp(order, order.type === 'custom_errand' ? 'CUSTOM_ERRAND_RECEIVED' : 'ORDER_PLACED').catch(e => {
        this.logger.warn(`Failed to dispatch Order Placed WhatsApp for #${order.orderNumber}: ${e.message}`);
      });

      // 2. Real-Time Alert to Customer Service WhatsApp Desk
      this.notificationsService.notifySupportNewOrder(order).catch(e => {
        this.logger.warn(`Failed to notify CS desk via WhatsApp for #${order.orderNumber}: ${e.message}`);
      });
    }

    // TRIGGER AUTOMATED VOICE CALL TO VENDOR
    if (order.paymentStatus === PaymentStatus.PAID && populatedVendor?.phone) {
      try {
        const itemsList = order.items.map(i => `${i.quantity} ${i.name}`);
        const message = `Hello, this is Erranders. You have a new order #${order.orderNumber} for ${order.total} Naira. Items: ${itemsList.join(', ')}. Please prepare it.`;
        this.notificationsService.sendSMS(populatedVendor.phone, message)
          .catch(e => this.logger.error(`Failed to trigger dispatch call: ${e.message}`));
        this.logger.log(`Triggered automated order dispatch SMS for order ${order.orderNumber} to ${populatedVendor.phone}`);
      } catch (e) {
        this.logger.error(`Failed to trigger dispatch call logic: ${e.message}`);
      }
    }

    // UPDATE GAMIFIED STREAK
    if (user && order.paymentStatus === PaymentStatus.PAID) {
      const today = new Date();
      if (!user.lastOrderDate) {
        user.streakCount = 1;
        user.highestStreak = Math.max(1, user.highestStreak || 0);
      } else {
        const oneWeek = 7 * 24 * 60 * 60 * 1000;
        const diff = today.getTime() - new Date(user.lastOrderDate).getTime();

        // If order was in a previous week (between 7 and 14 days)
        if (diff >= oneWeek && diff < 2 * oneWeek) {
          user.streakCount = (user.streakCount || 0) + 1;
        }
        // If order was more than 2 weeks ago, streak resets
        else if (diff >= 2 * oneWeek) {
          user.streakCount = 1;
        }
        // If less than 1 week, streak doesn't increment (already counted for this week)
      }

      user.lastOrderDate = today;
      if (user.streakCount > (user.highestStreak || 0)) {
        user.highestStreak = user.streakCount;
      }

      // Grant Free Delivery Token every 4 weeks
      if (user.streakCount > 0 && user.streakCount % 4 === 0) {
        user.freeDeliveryTokens = (user.freeDeliveryTokens || 0) + 1;
      }

      await user.save();
    }

    /*
     * Stock moves when money does.
     *
     * An abandoned checkout used to reserve — and therefore lose — the shelf: a student who reached Pay and closed the tab reduced the count without an order. Nothing
     * is deducted here unless the order was already paid at creation (wallet, or a trusted unpaid flow), and the payment paths deduct exactly once.
     */
    if ((order as any).paymentStatus === PaymentStatus.PAID) {
      await this.applyStockDeduction(order).catch((e) =>
        this.logger.error(`Stock deduction failed for ${order.orderNumber}: ${e?.message || e}`),
      );
    }

    return order.populate([
      { path: 'customer', select: 'firstName lastName phone avatar' },
      { path: 'vendor', select: 'storeName logo phone' },
    ]);
  }

  /**
   * Smart Order Broadcast Algorithm:
   * 1. Find available erranders near the vendor location
   * 2. Sort by distance and rating
   * 3. Assign to the closest, highest-rated available errander
   * 4. If no errander available, mark as broadcast and retry via cron
   */
  private async broadcastToErranders(order: Order): Promise<void> {
    if (order.type === 'custom_errand') {
      // Broadcast custom errands based on pickup location coordinates if available
      // For now, broadcast to all since we don't have coords for arbitrary strings yet
      const erranders = await this.erranderModel.find(this.notifiableErranderFilter());
      if (erranders.length > 0) {
        await this.redisService.publish('order:new', {
          orderId: order._id,
          vendorName: 'CUSTOM LOGISTICS',
          deliveryLocation: order.deliveryLocation,
          total: order.total,
          erranderIds: erranders.map((e) => e.user.toString()),
        });
      }
      return;
    }
    const vendor = await this.vendorModel.findById(order.vendor);
    if (!vendor || !vendor.location?.coordinates) return;

    const [lng, lat] = vendor.location.coordinates;

    // Find available erranders nearby using Redis geo
    const nearbyErranderIds = await this.redisService.georadius(
      'erranders:locations',
      lng,
      lat,
      5,
      'km',
    );

    if (nearbyErranderIds.length > 0) {
      // Get available erranders and sort by rating
      const erranders = await this.erranderModel
        .find({
          user: { $in: nearbyErranderIds.map((id) => new Types.ObjectId(id)) },
          status: ErranderStatus.AVAILABLE,
        })
        .sort({ rating: -1 });

      if (erranders.length > 0) {
        // Publish to Redis channel for real-time notification
        await this.redisService.publish('order:new', {
          orderId: order._id,
          vendorName: vendor.storeName,
          vendorLocation: vendor.location,
          deliveryLocation: order.deliveryLocation,
          total: order.total,
          erranderIds: erranders.map((e) => e.user.toString()),
        });
        return;
      }
    }

    // Mark for retry if no erranders found
    order.isBroadcasted = true;
    order.broadcastAttempts += 1;
    await order.save();
  }

  async updateStatus(
    orderId: string,
    status: OrderStatus,
    userId: string,
    note?: string,
  ): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    if (status === OrderStatus.CANCELLED) {
      return this.cancelOrder(orderId, userId, note || 'Cancelled via status update');
    }

    const previousStatus = order.status;

    order.status = status;
    order.statusHistory.push({
      status,
      timestamp: new Date(),
      note: note || `Status changed to ${status}`,
    });

    // Aggressive Notifications & Status Checks
    const populated = await order.populate([
      { path: 'customer', select: 'email firstName' },
      { path: 'vendor', select: 'email storeName' },
      { path: 'errander', select: 'email firstName' },
    ]);

    if (status === OrderStatus.DELIVERED && previousStatus !== OrderStatus.DELIVERED) {
      order.actualDeliveryTime = new Date();
      await this.processErranderPayout(order);
      if (populated.vendor) {
        const updater = await this.userModel.findById(userId);
        if (updater && (updater.role === 'admin' || (updater.role as string) === 'support')) {
          await this.processVendorPayout(populated as Order);
        }
      }

      // Trigger engagement updates
      if (order.customer) {
        await this.rewardsService.updateUserStats((order.customer as any)._id.toString(), { orders: 1, streak: true });
      }
      if (order.errander) {
        // Find owner user ID from errander profile
        const errander = await this.erranderModel.findById((order.errander as any)._id);
        if (errander) {
          await this.rewardsService.updateUserStats(errander.user.toString(), { deliveries: 1 });
        }
      }

      const vendorId = order.vendor as any;
      await this.vendorModel.findByIdAndUpdate(vendorId, {
        $inc: {
          totalOrders: 1,
          totalRevenue: order.total
        }
      });

      // Increment orderCount for items
      if (order.items && order.items.length > 0) {
        for (const item of order.items) {
          if (item.product) {
            await this.productModel.findByIdAndUpdate(item.product, { $inc: { orderCount: item.quantity } });
          }
        }
      }

      if ((order as any).menuItems && (order as any).menuItems.length > 0) {
        for (const mItem of (order as any).menuItems) {
          if (mItem.menuItem) {
            await this.menuItemModel.findByIdAndUpdate(mItem.menuItem, { $inc: { orderCount: mItem.quantity } });
          }
        }
      }

      // Detailed Delivery Email with Summary
      if (populated.customer && (populated.customer as any).email) {
        this.emailService.sendOrderDelivered((populated.customer as any).email, populated);
      }
    }

    if (populated.customer && (populated.customer as any).email) {
      if (status === OrderStatus.CONFIRMED) {
        try {
          await this.emailService.sendPaymentReceipt(
            (populated.customer as any).email,
            order.total,
            order.orderNumber,
            (order as any).paymentMethod || 'card'
          );
          await this.emailService.sendOrderConfirmation(
            (populated.customer as any).email,
            populated
          );
        } catch (e) {
          this.logger.error(`Failed to send confirmation emails for order ${orderId}: ${e.message}`);
        }
      } else {
        this.emailService.sendOrderStatusUpdate(
          (populated.customer as any).email,
          order.orderNumber,
          status,
          note,
        );
      }
    }



    // Payout vendor once the errander picks up the order
    if (status === OrderStatus.PICKED_UP && populated.vendor) {
      await this.processVendorPayout(populated as Order);
    }

    await order.save();

    // Real-time WebSocket Notification
    await this.notifyOrderStatusUpdate(populated, status, note);

    // Update Redis cache
    await this.redisService.setJSON(
      `order:${orderId}`,
      { status, updatedAt: new Date() },
      3600,
    );

    // Publish status update for real-time tracking
    await this.redisService.publish('order:status', {
      orderId,
      status,
      updatedBy: userId,
      timestamp: new Date(),
    });

    return order.populate([
      { path: 'customer', select: 'firstName lastName phone avatar deliveryAddress location' },
      { path: 'vendor', select: 'storeName logo phone address' },
      { path: 'errander', select: 'firstName lastName phone avatar user' },
      { path: 'interception.secondErrander', select: 'firstName lastName phone avatar' },
    ]);
  }

  async acceptOrder(orderId: string, erranderId: string, isAdmin = false): Promise<Order> {
    const isBatchActive = await this.batchDeliveryService.isWindowActive();
    // Allow multiple concurrent orders (up to 5 max) to clear more orders


    // Find errander profile, or auto-create if they just signed up and haven't fetched profile
    let errander = await this.erranderModel.findOne({
      user: new Types.ObjectId(erranderId),
    });

    const guarded = await this.orderModel.findById(orderId).select('orderNumber pharmacistReview').lean();
    const coldOrder = await this.orderModel.findById(orderId).select('orderNumber requiresColdChain').lean();
    if (coldOrder && (coldOrder as any).requiresColdChain) {
      const riderProfile = await this.erranderModel.findOne({ user: new Types.ObjectId(erranderId) }).select('hasColdChainBag').lean();
      if (!(riderProfile as any)?.hasColdChainBag) {
        throw new BadRequestException(
          `Order #${(coldOrder as any).orderNumber} carries cold-chain medicine. Turn on "cold bag" in your profile before accepting it.`,
        );
      }
    }

    if (guarded && (guarded as any).pharmacistReview?.status === 'pending') {
      throw new BadRequestException(
        `Order #${(guarded as any).orderNumber} is waiting for a pharmacist to review its prescription. It will appear in the pool once cleared.`,
      );
    }

    if (!errander) {
      errander = await this.erranderModel.create({
        user: new Types.ObjectId(erranderId),
        status: ErranderStatus.OFFLINE,
      });
    }

    // Check verification level limits
    const targetOrder = await this.orderModel.findById(orderId);
    const terminalStatuses = [OrderStatus.DELIVERED, OrderStatus.CANCELLED, OrderStatus.REFUNDED];
    const erranderAcceptableStatuses = [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.NEGOTIATING, OrderStatus.AWAITING_PAYMENT, OrderStatus.AWAITING_PAYMENT_CONFIRMATION];

    if (!targetOrder) {
      throw new BadRequestException('Order not found');
    }
    if (isAdmin && terminalStatuses.includes(targetOrder.status as any)) {
      throw new BadRequestException(`Order is in terminal status (${targetOrder.status}) and cannot be assigned`);
    }
    if (!isAdmin && !erranderAcceptableStatuses.includes(targetOrder.status as any)) {
      throw new BadRequestException('Order is no longer available');
    }

    const level = errander.verificationLevel || 1;
    if (!isAdmin) {
      if (level < 2) {
        throw new BadRequestException('You must be verified (at least Tier 2) to accept orders.');
      }
      if (level < 3) {
        const orderValue = targetOrder.total || (targetOrder.customDetails?.estimatedItemCost || 0);
        if (orderValue > 3000) {
          throw new BadRequestException('You need Tier 3 (Verified Pro) status to accept orders above ₦3,000');
        }
        if (targetOrder.paymentMethod === 'cash' && !targetOrder.isBarter && !targetOrder.customDetails?.description?.includes('Barter')) {
          throw new BadRequestException('You need Tier 3 (Verified Pro) status to accept Cash on Delivery orders');
        }
      }

      // Check current load
      const currentActiveCount = (errander.batchOrders?.length || 0) + (errander.currentOrder ? 1 : 0);

      const erranderSettings = await this.settingModel.findOne({ key: 'errander_settings' }).exec();
      const maxOrders = erranderSettings?.value?.maxConcurrentOrders || 0;

      if (maxOrders > 0 && currentActiveCount >= maxOrders) {
        throw new BadRequestException(
          isBatchActive
            ? `You have reached the maximum number of concurrent orders (${maxOrders}) for this batch window.`
            : 'You already have an active order. Complete it before accepting another.'
        );
      }
    }

    const isCustomErrand = targetOrder.type === 'custom_errand';
    const isNegotiating = targetOrder.status === OrderStatus.NEGOTIATING;
    const isCustomErrandPending = isCustomErrand && targetOrder.status === OrderStatus.PENDING;

    // Accepting an order does not pay for it.
    //
    // This used to promote any PENDING order straight to CONFIRMED, whatever its payment
    // status. Custom errands are listed while still unpaid, so a rider could accept one, be
    // told to collect, and deliver goods nobody had paid for — ten such errands had gone out
    // unpaid before this was caught. An unpaid order now waits at AWAITING_PAYMENT, which is
    // the same state a negotiating order already used.
    const isPaid = targetOrder.paymentStatus === PaymentStatus.PAID;
    const newStatus = !isPaid
      ? OrderStatus.AWAITING_PAYMENT
      : targetOrder.status === OrderStatus.PENDING
        ? OrderStatus.CONFIRMED
        : isNegotiating
          ? OrderStatus.CONFIRMED
          : targetOrder.status;

    const updateSet: any = {
      errander: new Types.ObjectId(erranderId),
      status: newStatus,
    };

    if ((isNegotiating || isCustomErrandPending) && targetOrder.proposedDeliveryFee) {
      const newFee = targetOrder.proposedDeliveryFee;
      const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const commissionPercent = Number(errandSetting?.value?.customErrandCommissionPercentage ?? 20);
      const customerFixedFee = Number(errandSetting?.value?.customErrandCustomerFee ?? errandSetting?.value?.convenienceFee ?? 100);
      const ninjaCommission = Math.round(newFee * (commissionPercent / 100));
      const erranderPayout = Math.max(0, newFee - ninjaCommission);

      if (targetOrder.type === OrderType.CUSTOM_ERRAND) {
        const itemCost = targetOrder.customDetails?.estimatedItemCost || targetOrder.subtotal || 0;
        updateSet.serviceFee = customerFixedFee;
        updateSet.deliveryFee = newFee;
        updateSet.erranderShare = erranderPayout;
        updateSet.erranderPayout = erranderPayout;
        updateSet.platformShare = customerFixedFee + ninjaCommission;
        updateSet.total = itemCost + newFee + customerFixedFee;
      } else {
        updateSet.serviceFee = 0;
        updateSet.deliveryFee = newFee;
        updateSet.erranderShare = erranderPayout;
        updateSet.erranderPayout = erranderPayout;
        updateSet.platformShare = ninjaCommission;
        updateSet.total = (targetOrder.total || 0) - (targetOrder.deliveryFee || 0) + newFee;
      }
    }

    // ATOMIC UPDATE: Only update if no errander is assigned yet and status hasn't changed
    // Admin bypasses the errander-not-assigned check to force-assign
    const filter: any = {
      _id: new Types.ObjectId(orderId),
      status: targetOrder.status
    };
    if (!isAdmin) {
      // For normal erranders, ensure no one else grabbed it first
      // Match both missing field AND explicit null (from previous unassign/cancel)
      filter.$or = [
        { errander: { $exists: false } },
        { errander: null },
      ];
    }
    const order = await this.orderModel.findOneAndUpdate(
      filter,
      {
        $set: updateSet,
        $push: {
          statusHistory: {
            status: newStatus,
            timestamp: new Date(),
            note: isAdmin ? 'Order manually assigned by admin' : (isBatchActive ? 'Order accepted as part of Batch Delivery' : (isNegotiating || isCustomErrandPending ? 'Errander accepted proposed fee' : 'Order accepted by errander')),
          } as any
        }
      },
      { new: true }
    );

    if ((isNegotiating || isCustomErrandPending) && order) {
      try {
        await this.redisService.publish('notification:broadcast:negotiation', JSON.stringify({
          orderId: order._id.toString(),
          type: 'BID_ACCEPTED_DIRECTLY',
          payload: {
            orderId: order._id.toString(),
            riderId: erranderId,
            winningUserId: erranderId,
            agreedDeliveryFee: order.deliveryFee,
            total: order.total
          }
        }));
      } catch (e) {
        this.logger.error('Could not emit to negotiation gateway: ' + e);
      }
    }

    if (!order) {
      throw new BadRequestException('Order already accepted by another rider or is no longer available');
    }

    // Get the errander's user profile for details
    const erranderUser = await this.orderModel.db
      .collection('users')
      .findOne({ _id: new Types.ObjectId(erranderId) });

    // === CUSTOM ERRAND: Transfer item cost to errander's bank account ===
    if (order.type === OrderType.CUSTOM_ERRAND && order.customDetails?.estimatedItemCost > 0) {
      const erranderWallet = await this.walletsService.getOrCreateWallet(erranderId);
      const bankDetails = erranderWallet.bankDetails;

      if (!bankDetails?.accountNumber || !bankDetails?.bankCode) {
        // Rollback: unassign errander, preserve original status (negotiating or pending), and re-broadcast
        const restoredStatus = targetOrder.status || OrderStatus.NEGOTIATING;
        const rolledBackOrder = await this.orderModel.findByIdAndUpdate(
          orderId,
          {
            $unset: { errander: '' },
            $set: { status: restoredStatus },
            $push: {
              statusHistory: {
                status: restoredStatus,
                timestamp: new Date(),
                note: 'Acceptance rolled back — errander has no bank details',
              } as any
            }
          },
          { new: true }
        );
        errander.status = ErranderStatus.AVAILABLE;
        errander.currentOrder = null as any;
        errander.batchOrders = errander.batchOrders?.filter(id => id.toString() !== orderId) || [];
        await errander.save();

        if (rolledBackOrder) {
          this.broadcastNewOrderToErranders(rolledBackOrder).catch((e) =>
            this.logger.error(`Re-broadcast failed after bank details rollback for ${rolledBackOrder.orderNumber}: ${e?.message || e}`)
          );
        }

        throw new BadRequestException('You need to add your bank details in Wallet settings before accepting market-run errands. The item cost needs to be transferred to your bank.');
      }

      // ONLY INITIATE TRANSFER IF CUSTOMER HAS ALREADY PAID (e.g. upfront payment).
      // If the customer hasn't paid yet (negotiated order), this transfer will happen during payment verification.
      if (order.paymentStatus === PaymentStatus.PAID) {
        // Custom Errand payout to vendor should happen via store app
      }
    }

    // Update errander status and batch list (always use batchOrders to support multiple concurrent normal orders)
    errander.status = ErranderStatus.BUSY;
    if (!errander.batchOrders) errander.batchOrders = [];
    errander.batchOrders.push(order._id as Types.ObjectId);

    // Also set currentOrder for backwards compatibility with single-order tracking
    if (!isBatchActive && !errander.currentOrder) {
      errander.currentOrder = order._id as Types.ObjectId;
    }
    await errander.save();

    // Notify all parties via stored notifications + real-time
    await this.notifyOrderStatusUpdate(order, order.status as OrderStatus, 'Order accepted by errander');

    // Broadcast order accepted so it is removed from the dispatch pool for all other riders
    await this.redisService.publish('notification:broadcast:erranders', JSON.stringify({
      type: 'ORDER_ACCEPTED',
      data: {
        orderId: order._id.toString(),
        winningUserId: erranderUser?._id.toString() || erranderId
      }
    }));

    // Reward for Fast Acceptance (Compliance)
    const orderCreatedAt = (order as any).createdAt || new Date();
    const acceptanceDelay = (Date.now() - new Date(orderCreatedAt).getTime()) / 60000; // in minutes
    if (acceptanceDelay <= 3) {
      await this.rewardsService.updateUserStats(errander.user.toString(), { fastAccept: true });
      await this.rewardsService.addPoints(errander.user.toString(), 30, 'Compliance: Lightning-fast order acceptance (within 3 mins)');
    }

    // Send specific ORDER_ACCEPTED notification to customer with errander details
    const customerId = order.customer?._id || order.customer;
    if (customerId && erranderUser) {
      await this.notificationsService.sendOrderAccepted(
        customerId.toString(),
        order,
        erranderUser,
      );
      this.notificationsGateway.sendOrderAccepted(customerId.toString(), {
        orderId: order._id,
        orderNumber: order.orderNumber,
        errander: {
          id: erranderUser._id,
          firstName: erranderUser.firstName,
          lastName: erranderUser.lastName,
          phone: erranderUser.phone,
          avatar: erranderUser.avatar,
        },
      });
    }

    // Send order assignment confirmation to errander via WhatsApp
    if (erranderUser?.phone) {
      const vendorName = (order.vendor as any)?.storeName || 'Campus Store';
      const dest = typeof order.deliveryAddress === 'string' ? order.deliveryAddress : ((order.deliveryAddress as any)?.address || 'Hostel address provided');
      const itemsCount = order.items?.length || 1;
      const fee = order.deliveryFee || 300;

      this.notificationsService.notifyNinjaOrderAssigned(erranderUser.phone, {
        ninjaName: erranderUser.firstName,
        orderNumber: order.orderNumber,
        storeName: vendorName,
        deliveryAddress: dest,
        deliveryFee: fee,
        itemsCount,
      }).catch(e => this.logger.warn(`Failed to dispatch WhatsApp to Errand Ninja: ${e.message}`));
    }

    // Auto-create initial chat message for the order
    try {
      await this.chatService.createMessage({
        orderId: order._id.toString(),
        senderId: erranderId,
        receiverId: customerId?.toString() || '',
        message: `Hi! I'm ${erranderUser?.firstName || 'your rider'} and I've accepted your order #${order.orderNumber}. I'll be picking it up shortly! 🚀`,
        messageType: 'text',
      });
      this.logger.log(`Auto-created chat message for order ${order.orderNumber}`);
    } catch (e) {
      this.logger.warn(`Failed to auto-create chat for order ${order.orderNumber}: ${e}`);
    }

    return order.populate([
      { path: 'customer', select: 'firstName lastName phone avatar' },
      { path: 'vendor', select: 'storeName logo phone' },
      { path: 'errander', select: 'firstName lastName phone avatar' },
    ]);
  }

  async adminReassignOrder(orderId: string, newErranderId: string, revertStatus: boolean = true, forfeitFee: boolean = true): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    if (!order.errander) {
      throw new BadRequestException('Order is not currently assigned. Use standard assign instead.');
    }

    const oldErranderId = (order.errander as any)?._id?.toString() || order.errander?.toString();
    if (oldErranderId === newErranderId) {
      throw new BadRequestException('Order is already assigned to this errander.');
    }

    // Custom errand safety block
    if (order.type === OrderType.CUSTOM_ERRAND && order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('Cannot automatically reassign a Custom Errand that has already been paid/disbursed. Admin must resolve funds manually.');
    }

    const newErrander = await this.erranderModel.findOne({ user: new Types.ObjectId(newErranderId) });
    if (!newErrander) {
      throw new NotFoundException('New errander profile not found');
    }

    const oldErrander = await this.erranderModel.findOne({ user: new Types.ObjectId(oldErranderId) });

    const newStatus = revertStatus ? OrderStatus.CONFIRMED : order.status;

    // ATOMIC Update: swap errander, revert status, log history
    const updatedOrder = await this.orderModel.findByIdAndUpdate(
      orderId,
      {
        $set: {
          errander: new Types.ObjectId(newErranderId),
          status: newStatus,
        },
        $push: {
          statusHistory: {
            status: newStatus,
            timestamp: new Date(),
            note: `Admin reassigned order from ${oldErranderId} to ${newErranderId}`,
          } as any
        }
      },
      { new: true }
    );

    // Update Old Errander State
    if (oldErrander) {
      oldErrander.batchOrders = oldErrander.batchOrders?.filter(id => id.toString() !== orderId) || [];
      if (oldErrander.currentOrder?.toString() === orderId) {
        oldErrander.currentOrder = null as any;
      }
      if (oldErrander.batchOrders.length === 0 && !oldErrander.currentOrder) {
        oldErrander.status = ErranderStatus.AVAILABLE;
      }
      await oldErrander.save();

      // Ledger Reversal
      if (forfeitFee) {
        try {
          const transactions = await this.walletsService.getTransactions(oldErranderId);
          // Look for a credit transaction related to this order
          const payoutTx = transactions.find(t =>
            t.type === 'credit' &&
            (t.reference === order._id.toString() || t.description?.includes(order.orderNumber))
          );
          if (payoutTx) {
            await this.walletsService.forceDebitWallet(
              oldErranderId,
              payoutTx.amount,
              `Reversal due to order reassignment (Order #${order.orderNumber})`
            );
          }
        } catch (e) {
          this.logger.error(`Failed to reverse fee for errander ${oldErranderId} on order ${orderId}: ${e.message}`);
        }
      }
    }

    // Update New Errander State
    newErrander.status = ErranderStatus.BUSY;
    if (!newErrander.batchOrders) newErrander.batchOrders = [];
    if (!newErrander.batchOrders.some(id => id.toString() === orderId)) {
      newErrander.batchOrders.push(new Types.ObjectId(orderId));
    }
    await newErrander.save();

    if (!updatedOrder) {
      throw new InternalServerErrorException('Failed to reassign order');
    }

    // Broadcast update
    await this.redisService.publish('notification:broadcast:erranders', JSON.stringify({
      type: 'ORDER_REASSIGNED',
      data: { orderId: orderId, winningUserId: newErranderId }
    }));
    await this.notifyOrderStatusUpdate(updatedOrder, newStatus as OrderStatus, 'Order has been reassigned to a new dispatcher');

    // Notify newly assigned Errand Ninja via WhatsApp
    try {
      const newErranderUser = await this.userModel.findById(newErranderId).select('firstName phone');
      if (newErranderUser?.phone) {
        const vendorName = (updatedOrder.vendor as any)?.storeName || 'Campus Store';
        const dest = typeof updatedOrder.deliveryAddress === 'string' ? updatedOrder.deliveryAddress : ((updatedOrder.deliveryAddress as any)?.address || 'Hostel address provided');
        const itemsCount = updatedOrder.items?.length || 1;
        const fee = updatedOrder.deliveryFee || 300;

        this.notificationsService.notifyNinjaOrderAssigned(newErranderUser.phone, {
          ninjaName: newErranderUser.firstName,
          orderNumber: updatedOrder.orderNumber,
          storeName: vendorName,
          deliveryAddress: dest,
          deliveryFee: fee,
          itemsCount,
        }).catch(e => this.logger.warn(`Failed to dispatch WhatsApp to reassigned Errand Ninja: ${e.message}`));
      }
    } catch (e: any) {
      this.logger.warn(`Failed to notify reassigned ninja on WhatsApp: ${e.message}`);
    }

    return updatedOrder.populate([
      { path: 'customer', select: 'firstName lastName phone avatar' },
      { path: 'vendor', select: 'storeName logo phone' },
      { path: 'errander', select: 'firstName lastName phone avatar' },
    ]);
  }

  async completeOrder(orderId: string, erranderId: string, verificationCode: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    // Status guard: prevent completing already-delivered or cancelled orders
    const completableStatuses = ['in_transit', 'picked_up', 'confirmed', 'preparing', 'ready_for_pickup', 'interception_in_progress', 'pending',
      OrderStatus.IN_TRANSIT, OrderStatus.PICKED_UP, OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.INTERCEPTION_IN_PROGRESS, OrderStatus.PENDING];
    if (!completableStatuses.includes(order.status)) {
      throw new BadRequestException(`Order cannot be completed — current status is "${order.status}"`);
    }

    // Security check: only primary errander OR second errander (interception) can complete
    const errander = await this.erranderModel.findOne({ user: erranderId });
    if (!errander) throw new BadRequestException('Errander profile not found');

    const orderErranderId = (order.errander as any)?._id?.toString() || order.errander?.toString();
    const secondErranderId = order.interception?.secondErrander?.toString();
    const isSecondErrander = secondErranderId && (secondErranderId === erranderId.toString() || secondErranderId === errander._id.toString());
    const isPrimaryErrander = orderErranderId === errander._id.toString() || orderErranderId === erranderId.toString();

    this.logger.log(`completeOrder check: order.errander=${orderErranderId} secondErrander=${secondErranderId} vs erranderId=${erranderId.toString()}`);

    if (!isPrimaryErrander && !isSecondErrander) {
      this.logger.error(`Assignment mismatch: ${orderErranderId} or ${secondErranderId} !== ${erranderId.toString()}`);
      throw new BadRequestException('You are not assigned to this order');
    }

    // Verify Delivery PIN
    if (order.deliveryPin !== verificationCode) {
      throw new BadRequestException('Invalid Delivery PIN provided by student');
    }

    order.deliveryPinStatus = 'verified';
    order.status = OrderStatus.DELIVERED;
    order.actualDeliveryTime = new Date();
    order.statusHistory.push({
      status: OrderStatus.DELIVERED,
      timestamp: new Date(),
      note: 'Order completed via Delivery PIN',
    });

    // ERRANDER PAYOUT (guaranteed floor: standard ₦300 delivery fee yields at least ₦300 errander earnings for normal orders)
    let erranderEarnings = order.erranderPayout !== undefined && order.erranderPayout !== null ? order.erranderPayout : order.deliveryFee;
    if (order.type !== OrderType.CUSTOM_ERRAND && order.deliveryFee >= 300 && erranderEarnings < 300) {
      erranderEarnings = 300;
    }
    const hasInterception = order.interception && (order.interception.status === 'accepted' || order.interception.status === 'completed');
    if (hasInterception && order.interception!.secondErrander) {
      const { firstPct, secondPct } = await this.getInterceptionPercentages();
      const firstShare = Math.round(erranderEarnings * (firstPct / 100));
      const secondShare = Math.max(0, erranderEarnings - firstShare);
      await this.walletsService.creditWallet(
        order.errander.toString(),
        firstShare,
        `Delivery earnings (${firstPct}% Interception) for order ${order.orderNumber}`,
        order._id.toString(),
      );
      await this.walletsService.creditWallet(
        order.interception!.secondErrander.toString(),
        secondShare,
        `Delivery earnings (${secondPct}% Interception) for order ${order.orderNumber}`,
        order._id.toString(),
      );
    } else {
      await this.walletsService.creditWallet(
        erranderId,
        erranderEarnings,
        `Delivery earnings for order ${order.orderNumber}`,
        order._id.toString(),
      );
    }

    // VENDOR PAYOUT
    if (order.vendor) {
      await this.processVendorPayout(order);
    }

    // Free up errander or update batch
    const erranderDoc = await this.erranderModel.findOne({ user: new Types.ObjectId(erranderId) });
    if (erranderDoc) {
      if (erranderDoc.currentOrder?.toString() === orderId) {
        (erranderDoc as any).currentOrder = null;
      }
      erranderDoc.batchOrders = erranderDoc.batchOrders?.filter(id => id.toString() !== orderId) || [];

      if (!erranderDoc.currentOrder && (!erranderDoc.batchOrders || erranderDoc.batchOrders.length === 0)) {
        erranderDoc.status = ErranderStatus.AVAILABLE;
      }

      erranderDoc.totalDeliveries = (erranderDoc.totalDeliveries || 0) + 1;
      erranderDoc.totalEarnings = (erranderDoc.totalEarnings || 0) + erranderEarnings;

      await erranderDoc.save();
    }

    // Award Points for Order Completion
    await this.rewardsService.addPoints(order.customer.toString(), 25, `Completed order #${order.orderNumber}`);

    // Reward for Fast Delivery (Compliance)
    const pickupEvent = order.statusHistory.find(h => h.status === OrderStatus.PICKED_UP);
    if (pickupEvent) {
      const deliveryDuration = (Date.now() - new Date(pickupEvent.timestamp).getTime()) / 60000;
      if (deliveryDuration <= 15) {
        await this.rewardsService.updateUserStats(erranderId, { fastDelivery: true });
        await this.rewardsService.addPoints(erranderId, 50, 'Compliance: Super-fast delivery (within 15 mins of pickup)');
      }
    }

    // Reward for Erranders Consistency
    await this.rewardsService.addPoints(erranderId, 20, `Successful delivery of order #${order.orderNumber}`);

    // Batch Hero Bonus
    if (order.groupId) {
      await this.rewardsService.addPoints(erranderId, 15, 'Efficiency bonus: Successful Group Order delivery');
    }

    await order.save();

    // Auto-approve custom errand reconciliation and process refund upon delivery confirmation
    if (order.type === OrderType.CUSTOM_ERRAND && order.reconciliationStatus === 'submitted') {
      try {
        const custId = (order.customer?._id || order.customer)?.toString();
        await this.approveReconciliation(order._id.toString(), custId);
        this.logger.log(`Auto-approved reconciliation for delivered custom errand #${order.orderNumber}`);
      } catch (e: any) {
        this.logger.warn(`Failed to auto-approve custom errand reconciliation on delivery for #${order.orderNumber}: ${e.message}`);
      }
    }

    // Notify all
    await this.notifyOrderStatusUpdate(order, OrderStatus.DELIVERED, 'Order delivered successfully');

    // Re-trigger Detailed Delivery Email if not already sent by updateStatus (idempotency)
    const fullyPopulatedCustomer = await order.populate('customer', 'firstName email');
    if (fullyPopulatedCustomer.customer && (fullyPopulatedCustomer.customer as any).email) {
      this.emailService.sendOrderDelivered((fullyPopulatedCustomer.customer as any).email, {
        customerName: (fullyPopulatedCustomer.customer as any).firstName,
        orderNumber: order.orderNumber,
        total: order.total,
        items: order.items,
        id: order._id
      });
    }

    return order.populate([
      { path: 'customer', select: 'firstName lastName phone avatar' },
      { path: 'vendor', select: 'storeName logo phone' },
      { path: 'errander', select: 'firstName lastName phone avatar' },
    ]);
  }

  async bypassDeliveryPinWithPhoto(orderId: string, erranderId: string, imageUrl: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    // Status guard: prevent completing already-delivered or cancelled orders
    const completableStatuses = ['in_transit', 'picked_up', 'confirmed', 'preparing', 'ready_for_pickup', 'interception_in_progress', 'pending',
      OrderStatus.IN_TRANSIT, OrderStatus.PICKED_UP, OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.INTERCEPTION_IN_PROGRESS, OrderStatus.PENDING];
    if (!completableStatuses.includes(order.status)) {
      throw new BadRequestException(`Order cannot be completed — current status is "${order.status}"`);
    }

    // Security check: only assigned errander (or second errander) can complete
    const errander = await this.erranderModel.findOne({ user: erranderId });
    if (!errander) throw new BadRequestException('Errander profile not found');

    const orderErranderId = (order.errander as any)?._id?.toString() || order.errander?.toString();
    const secondErranderId = order.interception?.secondErrander?.toString();
    const isSecondErrander = secondErranderId && (secondErranderId === erranderId.toString() || secondErranderId === errander._id.toString());
    const isPrimaryErrander = orderErranderId === errander._id.toString() || orderErranderId === erranderId.toString();

    if (!isPrimaryErrander && !isSecondErrander) {
      throw new BadRequestException('You are not assigned to this order');
    }

    if (!imageUrl) {
      throw new BadRequestException('Photo proof is required for contactless drop-off');
    }

    order.deliveryPinStatus = 'bypassed_contactless';
    order.contactlessDropoffImage = imageUrl;
    order.status = OrderStatus.DELIVERED;
    order.actualDeliveryTime = new Date();
    order.statusHistory.push({
      status: OrderStatus.DELIVERED,
      timestamp: new Date(),
      note: 'Order completed via Contactless Drop-off (Photo Proof)',
    });

    // ERRANDER PAYOUT (guaranteed floor: standard ₦300 delivery fee yields at least ₦300 errander earnings for normal orders)
    let erranderEarnings = order.erranderPayout !== undefined && order.erranderPayout !== null ? order.erranderPayout : order.deliveryFee;
    if (order.type !== OrderType.CUSTOM_ERRAND && order.deliveryFee >= 300 && erranderEarnings < 300) {
      erranderEarnings = 300;
    }
    const hasInterception = order.interception && (order.interception.status === 'accepted' || order.interception.status === 'completed');
    if (hasInterception && order.interception!.secondErrander) {
      const { firstPct, secondPct } = await this.getInterceptionPercentages();
      const firstShare = Math.round(erranderEarnings * (firstPct / 100));
      const secondShare = Math.max(0, erranderEarnings - firstShare);
      await this.walletsService.creditWallet(
        order.errander.toString(),
        firstShare,
        `Delivery earnings (${firstPct}% Interception) for order ${order.orderNumber}`,
        order._id.toString(),
      );
      await this.walletsService.creditWallet(
        order.interception!.secondErrander.toString(),
        secondShare,
        `Delivery earnings (${secondPct}% Interception) for order ${order.orderNumber}`,
        order._id.toString(),
      );
    } else {
      await this.walletsService.creditWallet(
        erranderId,
        erranderEarnings,
        `Delivery earnings for order ${order.orderNumber}`,
        order._id.toString(),
      );
    }

    // Free up errander or update batch
    const erranderDoc = await this.erranderModel.findOne({ user: new Types.ObjectId(erranderId) });
    if (erranderDoc) {
      if (erranderDoc.currentOrder?.toString() === orderId) {
        (erranderDoc as any).currentOrder = null;
      }
      erranderDoc.batchOrders = erranderDoc.batchOrders?.filter(id => id.toString() !== orderId) || [];

      if (!erranderDoc.currentOrder && (!erranderDoc.batchOrders || erranderDoc.batchOrders.length === 0)) {
        erranderDoc.status = ErranderStatus.AVAILABLE;
      }

      erranderDoc.totalDeliveries = (erranderDoc.totalDeliveries || 0) + 1;
      erranderDoc.totalEarnings = (erranderDoc.totalEarnings || 0) + erranderEarnings;

      await erranderDoc.save();
    }

    // Award Points for Order Completion
    await this.rewardsService.addPoints(order.customer.toString(), 25, `Completed order #${order.orderNumber}`);

    // Reward for Erranders Consistency
    await this.rewardsService.addPoints(erranderId, 20, `Successful delivery of order #${order.orderNumber}`);

    await order.save();

    // Auto-approve custom errand reconciliation and process refund upon delivery confirmation
    if (order.type === OrderType.CUSTOM_ERRAND && order.reconciliationStatus === 'submitted') {
      try {
        const custId = (order.customer?._id || order.customer)?.toString();
        await this.approveReconciliation(order._id.toString(), custId);
        this.logger.log(`Auto-approved reconciliation for contactless delivered custom errand #${order.orderNumber}`);
      } catch (e: any) {
        this.logger.warn(`Failed to auto-approve custom errand reconciliation on contactless delivery for #${order.orderNumber}: ${e.message}`);
      }
    }

    await this.notifyOrderStatusUpdate(order, OrderStatus.DELIVERED, 'Order delivered via Contactless Drop-off');
    return this.findById(orderId);
  }

  async getCustomerOrders(customerId: string, page: any = 1, limit: any = 20, req?: any) {
    const p = Math.max(1, parseInt(page) || 1);
    const l = Math.max(1, parseInt(limit) || 20);
    const skip = (p - 1) * l;

    const filter: any = { customer: new Types.ObjectId(customerId) };
    // Campus tenancy: a student only ever sees their own campus's orders.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      // Campus-less CUSTOM errands and Barter peer-to-peer deliveries are visible
      // to riders across campuses.
      filter.$and = [
        {
          $or: [
            { institution },
            // A custom errand is a one-off request, not a storefront: the customer picks a
            // location by hand and a rider decides whether the trip is worth it. Scoping them
            // to one campus meant a request raised in a hall two campuses away sat invisible
            // to every rider, while the admin — who sees across campuses — reported it as
            // missing from the board.
            { type: OrderType.CUSTOM_ERRAND },
            { isBarter: true },
            { 'customDetails.description': { $regex: /Barter/i } },
          ],
        },
      ];
    }

    const [orders, total] = await Promise.all([
      this.orderModel
        .find(filter)
        .populate('vendor', 'storeName logo banner isOnline businessHours openingTime closingTime isOpen')
        .populate('errander', 'firstName lastName phone avatar')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(l),
      this.orderModel.countDocuments(filter),
    ]);

    const augmentedOrders = orders.map((o: any) => {
      const orderObj = o.toObject ? o.toObject() : o;
      if (orderObj.vendor) {
        orderObj.vendor = augmentVendor(orderObj.vendor);
      }
      return orderObj;
    });

    return { orders: augmentedOrders, total };
  }

  async getVendorOrders(vendorId: string, status?: OrderStatus, page: any = 1, limit: any = 50, req?: any) {
    if (!Types.ObjectId.isValid(vendorId)) {
      return { orders: [], total: 0 };
    }
    const filter: any = { vendor: new Types.ObjectId(vendorId) };
    if (status) {
      filter.status = status;
    } else {
      filter.status = { $nin: [OrderStatus.PENDING, OrderStatus.NEGOTIATING, OrderStatus.AWAITING_PAYMENT] };
    }

    // Campus tenancy: this vendor's order list is restricted to the caller's campus.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      const campusId = String(institution);
      filter.institution = Types.ObjectId.isValid(campusId) ? { $in: [new Types.ObjectId(campusId), campusId] } : campusId;
    }

    const p = Math.max(1, parseInt(page) || 1);
    const l = Math.max(1, parseInt(limit) || 20);
    const skip = (p - 1) * l;

    const [orders, total] = await Promise.all([
      this.orderModel
        .find(filter)
        .populate('customer', 'firstName lastName phone avatar')
        .populate('errander', 'firstName lastName phone avatar')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(l),
      this.orderModel.countDocuments(filter),
    ]);
    return { orders, total };
  }

  async findByVendorOwner(ownerId: string, status?: OrderStatus, page = 1, limit = 10, vendorId?: string, req?: any): Promise<{ orders: Order[]; total: number }> {
    this.logger.log(`findByVendorOwner() ownerId=${ownerId} status=${status} vendorId=${vendorId} page=${page} limit=${limit}`);

    if (vendorId) {
      this.logger.log(`findByVendorOwner() Direct vendor lookup for vendorId=${vendorId}`);
      return this.getVendorOrders(vendorId, status, page, limit, req);
    }

    try {
      const ownerObjId = typeof ownerId === 'string' ? new Types.ObjectId(ownerId) : ownerId;
      const vendors = await this.vendorModel.find({ owner: ownerObjId });
      this.logger.log(`findByVendorOwner() found ${vendors.length} vendors for ownerId=${ownerId}`);

      if (!vendors.length) {
        this.logger.warn(`findByVendorOwner() NO VENDORS FOUND for ownerId=${ownerId}`);
        return { orders: [], total: 0 };
      }

      const vendorIds = vendors.map(v => v._id);
      this.logger.log(`findByVendorOwner() found vendorIds=[${vendorIds.join(', ')}]`);

      const filter: any = { vendor: { $in: vendorIds } };
      if (status) {
        filter.status = status;
      } else {
        filter.status = { $nin: [OrderStatus.PENDING, OrderStatus.NEGOTIATING, OrderStatus.AWAITING_PAYMENT] };
      }

      // Campus tenancy: the vendor's own order list may only ever contain
      // orders stamped with the caller's institution.
      const institution = await this.resolveInstitution(req);
      if (institution) {
      const campusId = String(institution);
      filter.institution = Types.ObjectId.isValid(campusId) ? { $in: [new Types.ObjectId(campusId), campusId] } : campusId;
    }

      const p = Math.max(1, Number(page) || 1);
      const l = Math.max(1, Number(limit) || 50);
      const skip = (p - 1) * l;

      const [orders, total] = await Promise.all([
        this.orderModel
          .find(filter)
          .populate('customer', 'firstName lastName phone avatar')
          .populate('errander', 'firstName lastName phone avatar')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(l),
        this.orderModel.countDocuments(filter),
      ]);

      this.logger.log(`findByVendorOwner() returning ${orders.length} orders. Total=${total}`);
      return { orders, total };
    } catch (error: any) {
      this.logger.error(`findByVendorOwner() ERROR: ${error.message}`);
      throw error;
    }
  }

  async submitFeedback(id: string, feedback: string) {
    if (!feedback || feedback.trim() === '') {
      throw new BadRequestException('Feedback cannot be empty');
    }
    const order = await this.orderModel.findByIdAndUpdate(
      id,
      { abandonmentFeedback: feedback },
      { new: true }
    );
    if (!order) throw new NotFoundException('Order not found');
    return { success: true, message: 'Feedback submitted successfully' };
  }


  /**
   * Riders collect a parcel, not a diagnosis.
   *
   * A discreet order reaches the rider without item names: they still get the store, the address, the PIN and the fee, and the packing
   * note says nothing a glance at their phone could reveal. The customer and the pharmacy see the real contents.
   */
  private maskForRider(order: any) {
    if (!order || order.isDiscreet !== true) return order;
    return {
      ...order,
      items: (order.items || []).map((item: any) => ({ ...item, name: 'Pharmacy item' })),
      packs: (order.packs || []).map((pack: any) => ({
        ...pack,
        items: (pack.items || []).map((item: any) => ({ ...item, name: 'Pharmacy item' })),
      })),
      vendorNote: '',
      customerNote: '',
    };
  }

  async getErranderOrders(erranderId: string, req?: any) {
    const filter: any = {
      $or: [
        { errander: new Types.ObjectId(erranderId) },
        { 'interception.secondErrander': new Types.ObjectId(erranderId) }
      ]
    };

    // Campus tenancy: a rider only ever sees work from their own campus,
    // plus any orders assigned to them that have no campus stamped.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      filter.$and = [
        {
          $or: [
            { institution },
            { institution: { $in: [null, undefined] } },
            { isBarter: true },
            { 'customDetails.description': { $regex: /Barter/i } },
          ],
        },
      ];
    }

    const orders = await this.orderModel
      .find(filter)
      .populate('vendor', 'storeName logo address location')
      .populate('customer', 'firstName lastName phone avatar deliveryAddress location gender')
      .sort({ createdAt: -1 })
      .lean();

    return orders.map((order: any) => {
      if (order.type !== OrderType.CUSTOM_ERRAND && order.deliveryFee >= 300 && (!order.erranderPayout || order.erranderPayout < 300)) {
        order.erranderPayout = order.deliveryFee;
        order.erranderShare = order.deliveryFee;
      }
      return this.maskForRider(order);
    });
  }

  async getAvailableOrders(req?: any) {
    const noErranderFilter = { $in: [null, undefined] };
    const filter: any = {
      /*
       * A prescription order that a pharmacist has not cleared must not appear in the pool: a rider who claims it would be
       * collecting medicine nobody has verified. It vanishes here the moment it is created and reappears on approval.
       */
      'pharmacistReview.status': { $ne: 'pending' },
      $or: [
        {
          status: { $in: [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.NEGOTIATING] },
          errander: noErranderFilter,
          deliveryOption: { $in: ['use_an_errander', null] }
        },
        {
          status: { $in: [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.NEGOTIATING] },
          errander: noErranderFilter,
          deliveryOption: { $exists: false }
        },
        {
          isGroupOrder: true,
          status: { $in: [OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP, OrderStatus.NEGOTIATING] },
          errander: noErranderFilter
        },
        {
          status: OrderStatus.INTERCEPTION_PENDING
        },
        {
          status: OrderStatus.PENDING,
          type: OrderType.CUSTOM_ERRAND,
          errander: noErranderFilter,
        }
      ]
    };

    // Campus tenancy: the errand board must never show another campus's errands.
    // Campus-less custom errands (or errands created prior to campus selection)
    // are visible to riders so they can be fulfilled.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      filter.$and = [
        {
          $or: [
            { institution },
            { institution: { $in: [null, undefined] }, type: OrderType.CUSTOM_ERRAND },
            { isBarter: true },
            { 'customDetails.description': { $regex: /Barter/i } },
          ],
        },
      ];
    }

    const orders = await this.orderModel
      .find(filter)
      .populate('vendor', 'storeName logo address location')
      .populate('customer', 'firstName lastName deliveryAddress location gender')
      .populate('errander', 'firstName lastName phone avatar')
      .sort({ createdAt: -1 })
      .lean();

    return orders.map((order: any) => {
      if (order.type !== OrderType.CUSTOM_ERRAND && order.deliveryFee >= 300 && (!order.erranderPayout || order.erranderPayout < 300)) {
        order.erranderPayout = order.deliveryFee;
        order.erranderShare = order.deliveryFee;
      }
      return this.maskForRider(order);
    });
  }

  async findById(id: string): Promise<any> {
    return this.withRetry(async () => {
      const order = await this.orderModel
        .findById(id)
        .populate('customer', 'firstName lastName phone avatar deliveryAddress location gender')
        .populate({
          path: 'vendor',
          select: 'storeName logo phone address location user owner',
          populate: { path: 'owner', select: 'phone' }
        })
        .populate('errander', 'firstName lastName phone user bankDetails')
        .populate('bids.errander', 'firstName lastName avatar phone')
        .populate('viewers.errander', 'firstName lastName avatar phone')
        .populate('interception.secondErrander', 'firstName lastName avatar phone')
        .maxTimeMS(10000)
        .lean();
      if (!order) throw new NotFoundException('Order not found');

      if (order.errander) {
        const erranderDetails = await this.erranderModel.findOne({ user: (order.errander as any)._id }).maxTimeMS(5000).lean();
        if (erranderDetails) {
          (order as any).erranderDetails = erranderDetails;
        }

        // Fetch wallet for bank details
        const wallet = await this.walletsService.getWallet((order.errander as any)._id as string);
        if (wallet?.bankDetails) {
          (order.errander as any).bankDetails = wallet.bankDetails;
        }
      }
      
      // Fetch standalone delivery bids (new negotiation flow) and merge into order.bids
      const deliveryBids = await this.deliveryBidModel.find({ order: new Types.ObjectId(order._id) })
        .populate('rider', 'firstName lastName avatar phone')
        .lean();
        
      if (deliveryBids && deliveryBids.length > 0) {
        if (!order.bids) order.bids = [];
        
        // Map standalone bids to the legacy embedded structure expected by the frontend
        const mappedBids = deliveryBids.map(bid => ({
          _id: bid._id,
          errander: bid.rider,
          amount: bid.bidAmount,
          status: bid.status,
          timestamp: (bid as any).createdAt || new Date(),
          lastNegotiatorRole: bid.lastNegotiatorRole
        }));
        
        // Merge without duplicating errander bids (prefer DeliveryBid if both exist for same errander)
        const mappedErranderIds = mappedBids.map(b => b.errander?._id?.toString());
        const filteredLegacyBids = order.bids.filter(b => b.errander && !mappedErranderIds.includes(b.errander._id?.toString()));
        
        order.bids = [...filteredLegacyBids, ...mappedBids];
      }



      // Attach WhatsApp Links
      const customerPhone = (order.customer as any)?.phone;
      const vendorPhone = (order.vendor as any)?.phone || (order.vendor as any)?.owner?.phone;
      const erranderPhone = (order.errander as any)?.phone;

      const formatWa = (p) => p ? `https://wa.me/${p.replace(/\+/g, '')}` : null;

      (order as any).whatsappLinks = {
        customer: formatWa(customerPhone),
        vendor: formatWa(vendorPhone),
        errander: formatWa(erranderPhone),
      };

      if (order.type !== OrderType.CUSTOM_ERRAND && order.deliveryFee >= 300 && (!order.erranderPayout || order.erranderPayout < 300)) {
        order.erranderPayout = order.deliveryFee;
        order.erranderShare = order.deliveryFee;
      }

      return order;
    }, 'findById');
  }

  /**
   * Correct the money when part of an order could not be supplied.
   *
   * A rider who cannot buy two items must not leave the customer paying for them, and the pharmacy must not be paid for stock it never handed over. This is the one
   * operation that keeps the three numbers honest at once: customer refunded, vendor share reduced, platform share left alone (the platform still did its work).
   *
   * If the vendor has already been credited, the difference is taken back from their wallet rather than silently swallowed.
   */
  async adjustUnavailableItems(
    orderId: string,
    adjustments: Array<{ index?: number; name?: string; quantity?: number }>,
    actorId?: string,
    refundOverride?: number,
    vendorAmountOverride?: number,
  ): Promise<any> {
    const order: any = await this.orderModel.findById(orderId).populate('vendor', 'storeName owner').exec();
    if (!order) throw new NotFoundException('Order not found');
    if (!Array.isArray(adjustments) || !adjustments.length) {
      throw new BadRequestException('Say which items were unavailable');
    }

    const isPackOrder = Array.isArray(order.packs) && order.packs.length > 0;
    const lines: any[] = isPackOrder ? order.packs.flatMap((pack: any) => pack.items || []) : (order.items || []);
    if (!lines.length) throw new BadRequestException('This order has no item lines to adjust');

    const subtotalBefore = Number(order.subtotal) || 0;
    const vendorShareBefore = Number(order.vendorShare) || 0;
    let removedValue = 0;
    const removed: Array<{ name: string; quantity: number; value: number }> = [];

    for (const adjustment of adjustments) {
      const line = typeof adjustment.index === 'number'
        ? lines[adjustment.index]
        : lines.find((l: any) => String(l.name || '').toLowerCase() === String(adjustment.name || '').toLowerCase());
      if (!line) continue;

      const available = Math.max(0, Number(line.quantity) || 0);
      const qty = Math.min(available, Math.max(1, Number(adjustment.quantity) || available));
      if (!qty) continue;

      const unitPrice = Number(line.price) || 0;
      const value = unitPrice * qty;
      removedValue += value;
      removed.push({ name: String(line.name || 'Item'), quantity: qty, value });

      line.quantity = available - qty;
    }

    if (!removed.length || removedValue <= 0) {
      throw new BadRequestException('Nothing to adjust: those items are not on this order');
    }

    // Drop lines that are now empty so the order reads what was actually supplied.
    const cleanLines = (items: any[]) => items.filter((l: any) => (Number(l.quantity) || 0) > 0);
    if (isPackOrder) {
      order.packs.forEach((pack: any) => { pack.items = cleanLines(pack.items || []); });
      order.packs = order.packs.filter((pack: any) => pack.items.length > 0);
      order.items = order.packs.flatMap((pack: any) => pack.items);
    } else {
      order.items = cleanLines(order.items || []);
    }

    /*
     * Vendor share follows what was actually supplied — and the pack fee is not part of the item ratio.
     *
     * The pharmacy keeps 100% of packaging, so folding it into the proportion would claw back part of a fee it earned. The ratio is taken over the *item* portion
     * only, and the result is floored at the packaging fee whenever anything was still supplied: jollof + fried rice + pack fee is what this shop should hold.
     */
    const packaging = Math.max(0, Number((order as any).packagingFee) || 0);
    const itemsSubtotalBefore = Math.max(0, subtotalBefore - packaging);
    const vendorItemsBefore = Math.max(0, vendorShareBefore - packaging);
    const vendorRatio = itemsSubtotalBefore > 0 ? vendorItemsBefore / itemsSubtotalBefore : 1;
    const removedVendorShareRaw = Math.round(removedValue * vendorRatio);
    const itemsRemain = lines.some((l: any) => (Number(l.quantity) || 0) > 0);
    const removedVendorShare = Math.min(
      vendorShareBefore,
      Math.max(0, Math.min(removedVendorShareRaw, vendorShareBefore - (itemsRemain ? packaging : 0))),
    );

    /*
     * The customer is refunded what they were charged for those lines. That is normally the line prices, but an operator who has the receipt in front of them can
     * state the figure — the customer's money is the part that must be exactly right.
     */
    const refundValue = refundOverride && refundOverride > 0 ? Math.round(refundOverride) : removedValue;

    const subtotalAfter = Math.max(0, subtotalBefore - removedValue);
    order.subtotal = subtotalAfter;
    order.total = Math.max(0, (Number(order.total) || 0) - refundValue);
    /*
     * An operator who knows the shop's correct figure can state it. That is the case here: jollof + fried rice + pack fee is ₦550 and no ratio should be allowed to
     * arrive somewhere else because of how the order was booked.
     */
    const vendorAfter = vendorAmountOverride !== undefined && vendorAmountOverride !== null
      ? Math.max(0, Math.min(vendorShareBefore, Math.round(vendorAmountOverride)))
      : Math.max(0, vendorShareBefore - removedVendorShare);
    const vendorReduction = vendorShareBefore - vendorAfter;
    order.vendorShare = vendorAfter;
    order.unavailableAdjustments = [
      ...(order.unavailableAdjustments || []),
      { at: new Date(), items: removed, refunded: refundValue, itemValue: removedValue, vendorReduction, by: actorId || 'system' },
    ];
    order.statusHistory.push({
      status: order.status,
      timestamp: new Date(),
      note: `Unavailable items removed: ${removed.map((r) => `${r.quantity}× ${r.name}`).join(', ')}. ₦${refundValue.toLocaleString()} refunded.`,
    });

    // Has the pharmacy already been paid? A credit transaction against this order is the evidence.
    const vendorOwnerId = String((order.vendor as any)?.owner || '');
    let clawedBack = 0;
    if (vendorOwnerId && vendorReduction > 0) {
      const paid = await (this.orderModel.db as any)
        .collection('transactions')
        .findOne({ order: order._id, type: 'credit' })
        .catch(() => null);

      if (paid) {
        try {
          await this.walletsService.debitWallet(
            vendorOwnerId,
            vendorReduction,
            `Reversal — items unavailable on order #${order.orderNumber}`,
            'refund',
          );
          clawedBack = vendorReduction;
        } catch (error: any) {
          // The vendor's wallet cannot cover it: force the correction so the books match the shelf.
          await this.walletsService
            .forceDebitWallet(vendorOwnerId, vendorReduction, `Reversal — items unavailable on order #${order.orderNumber}`)
            .then(() => { clawedBack = vendorReduction; })
            .catch((e: any) => this.logger.warn(`Vendor clawback failed for #${order.orderNumber}: ${e?.message || e}`));
        }
      }
    }

    await order.save();

    // The customer is made whole for what did not arrive, in their wallet.
    const customerId = String((order.customer as any)?._id || order.customer || '');
    if (customerId && refundValue > 0) {
      await this.walletsService
        .creditWallet(customerId, refundValue, `Refund — items unavailable on order #${order.orderNumber}`, String(order._id), `unavailable_${order.orderNumber}`)
        .catch((e: any) => this.logger.warn(`Customer refund failed for #${order.orderNumber}: ${e?.message || e}`));
    }

    await this.notificationsService
      .sendNotification(customerId, {
        title: 'Some items were unavailable',
        message: `${removed.map((r) => `${r.quantity}× ${r.name}`).join(', ')} could not be supplied. ₦${refundValue.toLocaleString()} has been refunded to your wallet.`,
        type: 'order_adjustment',
        data: { orderId: String(order._id) },
      } as any)
      .catch(() => undefined);

    if (vendorOwnerId) {
      await this.notificationsService
        .sendNotification(vendorOwnerId, {
          title: 'Order adjusted',
          message: `${removed.map((r) => r.name).join(', ')} marked unavailable. Your payout was reduced by ₦${vendorReduction.toLocaleString()}${clawedBack ? ' and reversed from your wallet' : ''}.`,
          type: 'order_adjustment',
          data: { orderId: String(order._id) },
        } as any)
        .catch(() => undefined);
    }

    return {
      ok: true,
      refunded: refundValue,
      vendorShare: order.vendorShare,
      vendorReduction,
      vendorClawedBack: clawedBack,
      subtotal: order.subtotal,
      total: order.total,
    };
  }

  /**
   * What the pharmacy actually got for one order, and whether it agrees with the order.
   *
   * Three numbers, from the ledger rather than from intent: credited (sum of credits against the order), reversed (debits naming the order), and the net. The check is
   * net === vendorShare — if it is not, the wallet and the order disagree and one of them is wrong.
   */
  async payoutAudit(orderId: string): Promise<any> {
    const order: any = await this.orderModel.findById(orderId).populate('vendor', 'owner storeName').lean().exec();
    if (!order) throw new NotFoundException('Order not found');

    const db = this.orderModel.db as any;
    const credits = await db
      .collection('transactions')
      .find({ order: order._id, type: 'credit' })
      .toArray()
      .catch(() => [] as any[]);
    const debits = await db
      .collection('transactions')
      .find({ type: 'debit', description: { $regex: String(order.orderNumber || ''), $options: 'i' } })
      .toArray()
      .catch(() => [] as any[]);

    const credited = credits.reduce((sum: number, t: any) => sum + (Number(t.amount) || 0), 0);
    const reversed = debits.reduce((sum: number, t: any) => sum + (Number(t.amount) || 0), 0);
    const net = credited - reversed;

    const ownerId = String((order.vendor as any)?.owner || '');
    const wallet = ownerId
      ? await (this.orderModel.db as any).collection('wallets').findOne({ owner: new Types.ObjectId(ownerId) }).catch(() => null)
      : null;

    const expected = Number(order.vendorShare) || 0;

    return {
      orderNumber: order.orderNumber,
      credited,
      reversed,
      net,
      expected,
      matches: Math.abs(net - expected) <= 1,
      walletBalance: wallet ? Number(wallet.balance) || 0 : null,
      adjustments: order.unavailableAdjustments || [],
    };
  }

  async processVendorPayout(order: Order): Promise<void> {
    const fullOrder = await this.orderModel.findById(order._id)
      .populate({
        path: 'vendor',
        populate: {
          path: 'owner',
          select: 'email firstName lastName'
        }
      });

    if (!fullOrder || !fullOrder.vendor) return;

    // A hosted store has no wallet: its money is released to the rider who pays it at the counter.
    if ((fullOrder as any).platformBuys) {
      this.logger.log(`No vendor payout for #${fullOrder.orderNumber}: platform buys from this store on the rider's behalf.`);
      return;
    }

    let vendorEarnings = (fullOrder as any).vendorShare;
    if (!vendorEarnings) {
      const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const markupPct = errandSetting?.value?.foodMarkupPercentage ?? 5;
      const MARKUP_FACTOR = 1 + (markupPct / 100);
      const vendorSubtotal = Math.round(fullOrder.subtotal / MARKUP_FACTOR);
      const vendorPackaging = fullOrder.packagingFee || 0; // Vendor gets 100% of packaging fee
      vendorEarnings = vendorSubtotal + vendorPackaging;
    }

    const vendorDoc = fullOrder.vendor as any;
    // Note: the user reference on vendor might be 'owner' or 'user'. Let's check which one it is.
    // In many places, vendor has 'owner'. 
    const vendorUser = vendorDoc.owner || vendorDoc.user;

    if (vendorUser && vendorUser._id) {
      const userId = vendorUser._id.toString();

      // Check if combo purchase (Admin has already pre-paid the business)
      let isCombo = false;
      if (fullOrder.packs) {
        for (const pack of fullOrder.packs) {
          for (const item of pack.items) {
            if (item.product) {
              const prod = await this.productModel.findById(item.product);
              if (prod && (prod as any).isPrepaidByPlatform) {
                isCombo = true;
                break;
              }
            }
          }
          if (isCombo) break;
        }
      }

      /*
       * Pay once.
       *
       * processVendorPayout runs on pickup and again on delivery, and a replayed status update runs it again. Without this check the pharmacy could be paid three
       * times for one order — and a later reversal would then leave the balance wrong in the other direction.
       */
      const alreadyPaid = await (this.orderModel.db as any)
        .collection('transactions')
        .findOne({ order: fullOrder._id, type: 'credit' })
        .catch(() => null);
      if (alreadyPaid) {
        this.logger.log(`Vendor already paid for order ${fullOrder.orderNumber}; skipping duplicate credit.`);
        return;
      }

      if (isCombo) {
        this.logger.log(`Skipping wallet credit for vendor on order ${fullOrder.orderNumber} because it is a pre-paid combo purchase.`);
        return;
      }

      // 1. Credit wallet for record keeping (Non-combo only)
      await this.walletsService.creditWallet(
        userId,
        vendorEarnings,
        `Earnings from order ${fullOrder.orderNumber}`,
        fullOrder._id.toString(),
      );

      // Instant payouts disabled as per new Daily Cron payout decision
      // const wantsInstant = wallet && wallet.payoutPreference === 'instant';
      const wantsInstant = false;

      if (wantsInstant) {
        // 2. Trigger instant withdrawal to bank account
        try {
          await this.walletsService.withdrawFunds(
            userId,
            vendorEarnings,
            vendorUser.email || 'vendor@erranders.com',
            `${vendorUser.firstName || 'Vendor'} ${vendorUser.lastName || ''}`.trim(),
            undefined,
            true // isInstant
          );
          this.logger.log(`Auto-payout initiated for vendor on order ${fullOrder.orderNumber}`);
        } catch (err: any) {
          // If payout fails (e.g. no bank account set), leave the funds in wallet
          this.logger.error(`Instant auto-payout failed for vendor on order ${fullOrder.orderNumber}: ${err.message}`);
        }
      } else {
        this.logger.log(`Funds retained in wallet for vendor on order ${fullOrder.orderNumber} (Instant Pref: ${wantsInstant})`);
      }
    }
  }

  private async processErranderPayout(order: Order): Promise<void> {
    const fullOrder = await this.orderModel.findById(order._id);
    if (!fullOrder || !fullOrder.errander) return;

    let baseEarnings = fullOrder.erranderPayout || fullOrder.deliveryFee;
    if (fullOrder.deliveryFee >= 300 && baseEarnings < 300) {
      baseEarnings = fullOrder.deliveryFee;
    }
    const erranderEarnings = baseEarnings + ((fullOrder as any).tips || 0);

    const erranderUserId = fullOrder.errander.toString();

    if (erranderUserId) {
      const hasInterception = fullOrder.interception && (fullOrder.interception.status === 'accepted' || fullOrder.interception.status === 'completed');
      if (hasInterception && fullOrder.interception!.secondErrander) {
        const firstShare = erranderEarnings * 0.6;
        const secondShare = erranderEarnings * 0.4;
        await this.walletsService.creditWallet(
          fullOrder.errander.toString(),
          firstShare,
          `Delivery earnings (60% Interception) for order ${fullOrder.orderNumber}`,
          fullOrder._id.toString(),
        );
        await this.walletsService.creditWallet(
          fullOrder.interception!.secondErrander.toString(),
          secondShare,
          `Delivery earnings (40% Interception) for order ${fullOrder.orderNumber}`,
          fullOrder._id.toString(),
        );
      } else {
        await this.walletsService.creditWallet(
          erranderUserId,
          erranderEarnings,
          `Delivery earnings for order ${fullOrder.orderNumber}`,
          fullOrder._id.toString(),
        );
      }
    }
  }

  async rateOrder(
    orderId: string,
    data: {
      vendorRating?: number;
      vendorReview?: string;
      erranderRating?: number;
      erranderReview?: string;
    }
  ): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    if (data.vendorRating) {
      if (order.hasRatedVendor) {
        throw new BadRequestException('Vendor has already been rated for this order');
      }
      order.vendorRating = data.vendorRating;
      order.vendorReview = data.vendorReview || '';
      order.hasRatedVendor = true;

      // Update Vendor Average Rating
      if (order.vendor) {
        const vendorId = (order.vendor as any)._id ? (order.vendor as any)._id.toString() : order.vendor.toString();
        const vendor = await this.vendorModel.findById(vendorId);
        if (vendor) {
          const currentRating = vendor.rating || 5.0; // Default to 5.0 if not set
          const totalRatings = vendor.totalRatings || 0;
          const newTotalRatings = totalRatings + 1;

          vendor.rating = ((currentRating * totalRatings) + data.vendorRating) / newTotalRatings;
          vendor.totalRatings = newTotalRatings;
          try {
            await this.vendorModel.updateOne(
              { _id: vendor._id },
              { $set: { rating: vendor.rating, totalRatings: vendor.totalRatings } }
            );
          } catch (error: any) {
            this.logger.error(`Error saving vendor in rateOrder: ${error.message}`, error.stack);
            throw new BadRequestException(`Vendor Validation error: ${error.message}`);
          }
        }
      }
    }

    if (data.erranderRating) {
      if (order.hasRatedErrander) {
        throw new BadRequestException('Errander has already been rated for this order');
      }
      order.erranderRating = data.erranderRating;
      order.erranderReview = data.erranderReview || '';
      order.hasRatedErrander = true;

      // Update Errander Average Rating
      let resolvedErranderUserId = null;
      if (order.errander) {
        const erranderRef = (order.errander as any)._id ? (order.errander as any)._id.toString() : order.errander.toString();
        resolvedErranderUserId = erranderRef;
        
        let errander: any = null;
        try {
          errander = await this.erranderModel.findOne({ user: new Types.ObjectId(erranderRef) });
        } catch (e) {
          // ignore cast error if erranderRef isn't a valid ObjectId
        }
        
        if (!errander) {
          // Fallback in case order.errander is actually the Errander ObjectId
          try {
            errander = await this.erranderModel.findById(erranderRef);
            if (errander && errander.user) {
              resolvedErranderUserId = (errander.user as any)._id ? (errander.user as any)._id.toString() : errander.user.toString();
            }
          } catch (e) {
            // ignore
          }
        }
        if (errander) {
          // Very simple moving average calculation
          const currentRating = errander.rating || 0;
          const deliveries = errander.totalDeliveries || 1;
          errander.rating = ((currentRating * (deliveries - 1)) + data.erranderRating) / deliveries;
          try {
            await this.erranderModel.updateOne(
              { _id: errander._id },
              { $set: { rating: errander.rating } }
            );
          } catch (error: any) {
            this.logger.error(`Error saving errander in rateOrder: ${error.message}`, error.stack);
            throw new BadRequestException(`Errander Validation error: ${error.message}`);
          }
        }
      }

      // Award points to Erranders for good rating
      if (data.erranderRating >= 4 && resolvedErranderUserId) {
        await this.rewardsService.updateUserStats(resolvedErranderUserId, { perfectRating: data.erranderRating === 5 });
        await this.rewardsService.addPoints(resolvedErranderUserId, data.erranderRating === 5 ? 50 : 20, `${data.erranderRating}-star rating bonus (Compliance)`);
      }
    }

    // Award Points to Customer for rating
    if (order.customer) {
      const customerId = (order.customer as any)._id ? (order.customer as any)._id.toString() : order.customer.toString();
      const ratingDelay = order.actualDeliveryTime ? (Date.now() - new Date(order.actualDeliveryTime).getTime()) / 60000 : Infinity; // minutes
      let pointReward = 20;
      if (ratingDelay <= 30) {
        pointReward += 30; // Promptness bonus!
        await this.rewardsService.updateUserStats(customerId, { promptRating: true });
        await this.rewardsService.addPoints(customerId, pointReward, `Compliance: Prompt 5-star rating bonus (within 30 mins)`);
      } else {
        await this.rewardsService.addPoints(customerId, pointReward, `Rated order #${order.orderNumber}`);
      }
    }

    try {
      await this.orderModel.updateOne(
        { _id: order._id },
        {
          $set: {
            vendorRating: order.vendorRating,
            vendorReview: order.vendorReview,
            hasRatedVendor: order.hasRatedVendor,
            erranderRating: order.erranderRating,
            erranderReview: order.erranderReview,
            hasRatedErrander: order.hasRatedErrander,
          },
        }
      );
    } catch (error: any) {
      this.logger.error(`Error saving order in rateOrder: ${error.message}`, error.stack);
      throw new BadRequestException(`Validation error: ${error.message}`);
    }
    return order;
  }

  async getStats(req?: any) {
    const filter: any = {};
    // Campus tenancy: an aggregate list is scoped like any other list.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      const campusId = String(institution);
      filter.institution = Types.ObjectId.isValid(campusId) ? { $in: [new Types.ObjectId(campusId), campusId] } : campusId;
    }

    const [totalOrders, activeOrders, completedOrders, totalRevenue] =
      await Promise.all([
        this.orderModel.countDocuments(filter),
        this.orderModel.countDocuments({
          ...filter,
          status: {
            $in: [
              OrderStatus.PENDING,
              OrderStatus.CONFIRMED,
              OrderStatus.PREPARING,
              OrderStatus.READY_FOR_PICKUP,
              OrderStatus.PICKED_UP,
              OrderStatus.IN_TRANSIT,
            ],
          },
        }),
        this.orderModel.countDocuments({ ...filter, status: OrderStatus.DELIVERED }),
        this.orderModel.aggregate([
          { $match: { ...filter, status: OrderStatus.DELIVERED } },
          { $group: { _id: null, total: { $sum: '$total' } } },
        ]),
      ]);

    return {
      totalOrders,
      activeOrders,
      completedOrders,
      totalRevenue: totalRevenue[0]?.total || 0,
    };
  }

  async reorder(orderId: string, customerId: string): Promise<Order> {
    const originalOrder = await this.orderModel.findById(orderId);
    if (!originalOrder) throw new NotFoundException('Original order not found');

    const orderData = {
      vendorId: originalOrder.vendor.toString(),
      items: originalOrder.items.map((item) => ({
        product: item.product,
        name: item.name,
        price: item.price,
        quantity: item.quantity,
        customizations: item.customizations,
        subtotal: item.subtotal,
      })),
      deliveryAddress: originalOrder.deliveryAddress,
      deliveryLocation: originalOrder.deliveryLocation,
      deliveryNotes: originalOrder.deliveryNotes,
      isReorder: true,
      originalOrderId: originalOrder._id,
    };

    return this.create(customerId, orderData);
  }


  async cancelOrder(orderId: string, userId: string, reason: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    const user = await this.userModel.findById(userId);
    const isAdmin = Boolean(user && ((user.role as string) === 'admin' || (user.role as string) === 'super_admin' || (user as any).isAdmin));

    const nonCancellableStatuses = [
      OrderStatus.PICKED_UP,
      OrderStatus.IN_TRANSIT,
      OrderStatus.DELIVERED,
      OrderStatus.CANCELLED,
      OrderStatus.REFUNDED,
    ];

    if (nonCancellableStatuses.includes(order.status)) {
      throw new BadRequestException(`Order cannot be cancelled at this stage (${order.status}). It has already been picked up or completed.`);
    }

    if (!isAdmin) {
      /*
       * A rider has already taken it on. Cancelling under them leaves an errand in someone's day that no longer exists,
       * so that call belongs to an admin (support), who can also tell the rider.
       */
      if (order.errander) {
        throw new BadRequestException(
          'A rider has already accepted this errand. Contact support to cancel it.',
        );
      }

      // For customers: allow cancellation before delivery has started
      const customerAllowedStatuses = [
        OrderStatus.PENDING,
        OrderStatus.AWAITING_PAYMENT,
        OrderStatus.NEGOTIATING,
        OrderStatus.SCHEDULED,
        OrderStatus.CONFIRMED,
      ];
      if (!customerAllowedStatuses.includes(order.status)) {
        throw new BadRequestException('Order cannot be cancelled at this stage. It is already being fulfilled.');
      }
    }

    order.status = OrderStatus.CANCELLED;
    order.cancelReason = reason;
    order.cancelledBy = new Types.ObjectId(userId);
    order.statusHistory.push({
      status: OrderStatus.CANCELLED,
      timestamp: new Date(),
      note: `Order cancelled: ${reason}`,
    });

    // Refund if paid
    if (order.paymentStatus === PaymentStatus.PAID) {
      await this.walletsService.creditWallet(
        order.customer.toString(),
        order.total,
        `Refund for cancelled order #${order.orderNumber}`,
        order._id.toString()
      );
      order.paymentStatus = PaymentStatus.REFUNDED;
    }

    const assignedErranderUser = order.errander;
    if (order.errander) {
      const errander = await this.erranderModel.findOne({ user: order.errander });
      if (errander) {
        if (errander.currentOrder?.toString() === orderId) {
          (errander as any).currentOrder = null;
        }
        errander.batchOrders = errander.batchOrders?.filter(id => id.toString() !== orderId) || [];

        if (!errander.currentOrder && (!errander.batchOrders || errander.batchOrders.length === 0)) {
          errander.status = ErranderStatus.AVAILABLE;
        }
        await errander.save();
      }

      // Explicitly detach rider so cancelled orders never linger as active for the ninja
      (order as any).previousErrander = order.errander;
      order.errander = null as any;
    }

    await order.save();

    // Direct real-time alert to the assigned rider that errand was cancelled
    if (assignedErranderUser) {
      try {
        this.notificationsGateway.sendToUser(assignedErranderUser.toString(), {
          type: 'ORDER_CANCELLED',
          title: 'Errand Cancelled',
          body: `Order #${order.orderNumber} was cancelled. ${reason ? 'Reason: ' + reason : ''}`,
          data: { orderId: order._id.toString(), orderNumber: order.orderNumber, status: OrderStatus.CANCELLED }
        });
      } catch (err) {
        this.logger.warn(`Failed to notify assigned errander ${assignedErranderUser} of cancellation: ${err.message}`);
      }
    }

    // Notify all
    await this.notifyOrderStatusUpdate(order, OrderStatus.CANCELLED, `Cancelled by customer: ${reason}`);

    // Real-time broadcast: remove from Available Orders pool and close negotiation rooms
    try {
      this.notificationsGateway.broadcastOrderCancelled({
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        status: OrderStatus.CANCELLED,
        reason
      });
      this.negotiationGateway.broadcastOrderCancelled(order._id.toString(), {
        orderId: order._id.toString(),
        orderNumber: order.orderNumber,
        reason
      });
    } catch (e) {
      this.logger.error(`Failed to broadcast order cancellation: ${e.message}`);
    }

    // Tell the assigned rider in the channel they will actually look at
    if (order.errander) {
      try {
        const riderUser: any = await this.userModel.findById(order.errander).select('firstName whatsappNumber phone');
        const riderPhone = this.phoneOf(riderUser);
        if (riderPhone) {
          await this.notificationsService.sendWhatsApp(
            riderPhone,
            [
              `Hi ${riderUser?.firstName || 'there'}, Erranders Bot here 🤖`,
              '',
              `Order #${order.orderNumber} has been cancelled by the customer.`,
              reason ? `Reason: ${reason}` : '',
              '',
              'Do not collect or deliver it. If you already spent on it, open the order and raise the cancellation so support can see it.',
            ].filter(Boolean).join('\n'),
            { isPriority: true },
          );
        }
      } catch (e: any) {
        this.logger.warn(`Cancellation WhatsApp to rider failed for #${order.orderNumber}: ${e.message}`);
      }
    }

    // Notify Support Team aggressively
    await this.notificationsService.notifySupportTeam(`User just cancelled order #${order.orderNumber}. Reason: ${reason}`);

    return order.populate([
      { path: 'customer', select: 'firstName lastName phone avatar' },
      { path: 'vendor', select: 'storeName logo phone' },
    ]);
  }

  async payWithWallet(orderId: string, customerId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    if (order.customer.toString() !== customerId.toString()) {
      throw new ForbiddenException('You can only pay for your own orders');
    }

    if (order.paymentStatus === PaymentStatus.PAID) {
      throw new BadRequestException('Order already paid');
    }

    // Debit wallet
    try {
      await this.walletsService.debitWallet(
        customerId,
        order.total,
        `Payment for order #${order.orderNumber}`
      );
    } catch (e: any) {
      throw new BadRequestException(e.message || 'Payment failed');
    }

    order.paymentStatus = PaymentStatus.PAID;

    if (order.type === OrderType.CUSTOM_ERRAND || (order as any).isCustomErrand) {
      order.status = order.status === OrderStatus.AWAITING_PAYMENT ? OrderStatus.CONFIRMED : OrderStatus.PENDING;
      order.statusHistory.push({
        status: order.status,
        timestamp: new Date(),
        note: 'Custom errand paid via wallet balance',
      });
      await order.save();

      // Handle Pooling
      if (order.intendedPoolId) {
        try {
          await this.joinPool(order.intendedPoolId.toString(), order._id.toString(), customerId);
        } catch (e) {
          this.logger.error(`Failed to securely join pool on wallet payment: ${e}`);
        }
      } else if (order.intendsToCreatePool) {
        try {
          await this.createErrandPool(order._id.toString(), customerId, order.customDetails?.description?.substring(0, 50) || 'Custom Errand Pool');
        } catch (e) {
          this.logger.error(`Failed to securely create pool on wallet payment: ${e}`);
        }
      }

      if (order.status === OrderStatus.CONFIRMED) {

        // Disburse custom errand item cost to the assigned errander
        if (order.type === OrderType.CUSTOM_ERRAND && order.errander) {
          const erranderWallet = await this.walletsService.getOrCreateWallet(order.errander.toString());
          if (erranderWallet.bankDetails?.accountNumber) {
            // Replaced with in-app vendor payout transfer
          }
        }

        try {
          const erranderUser: any = await this.userModel.findById(order.errander);
          if (erranderUser) {
            await this.chatService.createMessage({
              orderId: order._id.toString(),
              senderId: erranderUser._id.toString(),
              receiverId: customerId,
              message: `Hi! I'm ${erranderUser.firstName || 'your rider'} and I've locked in your custom errand #${order.orderNumber}. Let's discuss! 🚀`,
              messageType: 'text',
            });
            await this.notificationsService.sendNotification(erranderUser._id.toString(), {
              title: 'Payment Confirmed!',
              body: `Customer has paid for Order #${order.orderNumber} via Wallet. You can now start the errand!`,
              type: 'ORDER_CONFIRMED',
              data: { orderId: order._id.toString() },
            });
          }
        } catch (err) {
          this.logger.error('Failed to auto-create initial chat message for custom errand wallet payment:', err);
        }
      } else {
        await this.broadcastNewOrderToErranders(order);
      }

      if (order.customer) {
        const cust = await this.userModel.findById(order.customer);
        if (cust && cust.email) {
          this.emailService.sendPaymentReceipt(cust.email, order.total, order.orderNumber, 'wallet');
        }
      }
    } else {
      // Standard Vendor Order logic
      order.status = order.isPreOrder ? OrderStatus.SCHEDULED : OrderStatus.CONFIRMED;
      order.statusHistory.push({
        status: order.isPreOrder ? OrderStatus.SCHEDULED : OrderStatus.CONFIRMED,
        timestamp: new Date(),
        note: order.isPreOrder ? 'Order scheduled and paid via wallet balance' : 'Order paid via wallet balance',
      });
      await order.save();

      await this.broadcastNewOrderToErranders(order);

      if (order.customer) {
        const cust = await this.userModel.findById(order.customer);
        if (cust && cust.email) {
          this.emailService.sendPaymentReceipt(cust.email, order.total, order.orderNumber, 'wallet');
          this.emailService.sendOrderConfirmation(cust.email, order);
        }
      }

      if (order.vendor) {
        const populatedVendor = await this.vendorModel.findById(order.vendor).populate('owner');
        if (populatedVendor) {
          this.notificationsService.notifyVendor(populatedVendor, order).catch(e => {
            this.logger.error(`Vendor notification cascade failed from payWithWallet: ${e.message}`);
          });
        }
      }

      // Notify CS desk on WhatsApp
      this.notificationsService.notifySupportNewOrder(order).catch(e => {
        this.logger.warn(`Failed to notify CS desk via WhatsApp from payWithWallet: ${e.message}`);
      });
    }

    return order.populate([
      { path: 'customer', select: 'firstName lastName phone avatar' },
      { path: 'vendor', select: 'storeName logo phone' },
    ]);
  }

  //   async getOrdersForVendorOwner(ownerId: string, status?: OrderStatus, page = 1, limit = 10) {
  //   this.logger.log(`getOrdersForVendorOwner() ownerId=${ownerId}`);

  //   const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) });

  //   if (!vendor) {
  //     throw new NotFoundException('No vendor profile found for this account');
  //   }

  //   this.logger.log(`getOrdersForVendorOwner() found vendorId=${vendor._id}`);

  //   return this.getVendorOrders(vendor._id.toString(), status, page, limit);
  // }
  async getOrdersForVendorOwner(ownerId: string, status?: OrderStatus, page = 1, limit = 50) {
    this.logger.log(`getOrdersForVendorOwner() ownerId=${ownerId}`);

    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) });
    if (!vendor) throw new NotFoundException('No vendor profile found for this account');

    this.logger.log(`getOrdersForVendorOwner() found vendorId=${vendor._id}`);

    // TEMP: raw count - no filters at all
    const rawCount = await this.orderModel.countDocuments({ vendor: vendor._id });
    this.logger.log(`getOrdersForVendorOwner() RAW order count for this vendor = ${rawCount}`);

    // TEMP: check what the most recent orders in DB look like
    const sampleOrders = await this.orderModel.find().limit(3).select('vendor customer status orderNumber');
    // this.logger.log(`getOrdersForVendorOwner() sample DB orders = ${JSON.stringify(sampleOrders)}`);
    return this.getVendorOrders(vendor._id.toString(), status, page, limit);
  }

  async verifyOtp(orderId: string, otp: string, type: 'pickup' | 'delivery'): Promise<boolean> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    const expectedHash = type === 'pickup' ? (order as any).pickupOtpHash : order.deliveryOtpHash;
    if (!expectedHash) return true;

    const isMatch = await bcrypt.compare(otp, expectedHash);
    if (!isMatch) throw new BadRequestException(`Invalid ${type} OTP`);
    return true;
  }

  // Map to store last ping timestamp per order per target to prevent spam (e.g. orderId_target => timestamp)
  private pingRateLimits = new Map<string, number>();

  async pingParticipant(orderId: string, target: 'customer' | 'vendor' | 'errander', message: string, requestorId: string) {
    const order = await this.orderModel.findById(orderId).populate('customer vendor errander');
    if (!order) throw new NotFoundException('Order not found');

    const rateLimitKey = `${orderId}_${target}_${requestorId}`;
    const lastPing = this.pingRateLimits.get(rateLimitKey);
    const now = Date.now();
    // 2 minutes cooldown
    if (lastPing && (now - lastPing) < 2 * 60 * 1000) {
      throw new BadRequestException('Please wait a moment before pinging again.');
    }
    this.pingRateLimits.set(rateLimitKey, now);

    let targetUserId = null;
    let fallbackPhone = null;

    if (target === 'customer') {
      const cust = order.customer as any;
      if (cust) {
        targetUserId = cust._id.toString();
        fallbackPhone = cust.phone;
      }
    } else if (target === 'errander') {
      const err = order.errander as any;
      if (err) {
        // order.errander stores the user ID of the errander
        targetUserId = typeof err === 'object' ? err._id.toString() : err.toString();
      }
    } else if (target === 'vendor') {
      const ven = order.vendor as any;
      if (ven && ven.owner) {
        targetUserId = typeof ven.owner === 'object' ? ven.owner._id.toString() : ven.owner.toString();
      }
    }

    if (!targetUserId) {
      throw new BadRequestException(`Target ${target} not available for this order`);
    }

    let senderName = 'Someone';
    const requestor = await this.userModel.findById(requestorId);
    if (requestor) {
      senderName = `${requestor.firstName || ''} ${requestor.lastName || ''}`.trim() || 'Someone';
    }

    const defaultMsg = `${senderName} is trying to reach you regarding order #${order.orderNumber}.`;
    const finalMsg = message ? `${senderName}: ${message}` : defaultMsg;

    // Send push notification directly
    await this.notificationsService.sendNotification(targetUserId, {
      title: `🔔 Ping! Order #${order.orderNumber}`,
      body: finalMsg,
      type: 'PING_NOTIFICATION',
      data: { orderId: order._id.toString(), type: 'ping', senderName, orderNumber: order.orderNumber, target },
      skipSms: false
    });

    /*
     * And on WhatsApp. A ping is a person asking another person to respond now; push can be off and SMS only works when
     * a provider is configured, so the bot channel is the one that actually reaches them.
     */
    try {
      const targetDoc: any = await this.userModel.findById(targetUserId).select('firstName whatsappNumber phone');
      const targetPhone = this.phoneOf(targetDoc) || fallbackPhone;
      if (targetPhone) {
        const pingLink = target === 'vendor'
          ? `https://vendor.erranders.org/orders`
          : `https://www.erranders.org/dashboard/orders/${order._id}`;
        await this.notificationsService.sendWhatsApp(
          targetPhone,
          [
            `🔔 *Ping from ${senderName}*`,
            '',
            `Order #${order.orderNumber}`,
            message ? `"${message}"` : `${senderName} is trying to reach you about this order.`,
            '',
            `Open the order: ${pingLink}`,
          ].join('\n'),
          { isPriority: true },
        );
      }
    } catch (e: any) {
      this.logger.warn(`Ping WhatsApp failed for order #${order.orderNumber} (${target}): ${e.message}`);
    }

    return { success: true, message: `Pinged ${target} successfully` };
  }

  async resendDeliveryPin(orderId: string, requesterUserId?: string): Promise<{ success: boolean; message: string; pin?: string }> {
    const order = await this.orderModel.findById(orderId).populate('customer errander');
    if (!order) throw new NotFoundException('Order not found');

    if (!order.deliveryPin) {
      order.deliveryPin = Math.floor(1000 + Math.random() * 9000).toString();
      await order.save();
    }

    const customer = order.customer as any;
    if (customer && customer.phone) {
      await this.notificationsService.sendSMS(
        customer.phone,
        `Your Erranders Delivery PIN for Order #${order.orderNumber} is: ${order.deliveryPin}. Please share this 4-digit code with your Errand Ninja to receive your delivery.`,
        { forceSms: true }
      );
    }

    const customerId = customer?._id?.toString() || (order.customer ? order.customer.toString() : null);
    if (customerId) {
      await this.notificationsService.sendNotification(customerId, {
        title: `🔑 Delivery PIN: ${order.deliveryPin}`,
        body: `Your Erranders Delivery PIN for #${order.orderNumber} is ${order.deliveryPin}. Give this code to your rider.`,
        type: 'DELIVERY_PIN',
        data: { orderId: order._id.toString(), deliveryPin: order.deliveryPin, type: 'delivery_pin' },
        skipSms: true,
      });

      this.notificationsGateway.sendOrderStatusUpdate(customerId, {
        orderId: order._id.toString(),
        status: order.status,
        orderNumber: order.orderNumber,
        deliveryPin: order.deliveryPin,
        showArrivalModal: true,
      });
    }

    return {
      success: true,
      message: 'Delivery PIN sent successfully to customer via SMS and in-app alert',
      pin: order.deliveryPin,
    };
  }

  async generateAndSendOtp(
    orderId: string,
    type: 'pickup' | 'delivery',
    userId?: string
  ): Promise<{ success: boolean; message: string; method: string }> {
    const order = await this.orderModel.findById(orderId).populate('customer');
    if (!order) throw new NotFoundException('Order not found');

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const hash = await bcrypt.hash(otp, 10);

    let method = 'sms';

    if (type === 'pickup') {
      (order as any).pickupOtpHash = hash;
      const vendor = await this.vendorModel.findById(order.vendor).populate('owner');
      if (vendor && (vendor.owner as any)?.phone) {
        const phone = (vendor.owner as any).phone;
        await this.notificationsService.sendSMS(phone, `Erranders Pickup Code for #${order.orderNumber}: ${otp}`, { forceSms: true });
      }
    } else {
      order.deliveryOtpHash = hash;
      const customer = order.customer as any;
      if (customer && customer.phone) {
        await this.notificationsService.sendSMS(customer.phone, `Your Erranders Delivery Code for #${order.orderNumber} is: ${otp}. Do not share until delivery is complete.`, { forceSms: true });
      }
    }

    await order.save();
    return {
      success: true,
      message: 'OTP sent via SMS',
      method: 'sms'
    };
  }

  async resendOtpWithVoice(
    orderId: string,
    type: 'pickup' | 'delivery',
    userId?: string
  ): Promise<{ success: boolean; message: string; method: string }> {
    const order = await this.orderModel.findById(orderId).populate('customer');
    if (!order) throw new NotFoundException('Order not found');

    const otp = Math.floor(100000 + Math.random() * 900000).toString();
    const hash = await bcrypt.hash(otp, 10);

    let phone = '';
    if (type === 'pickup') {
      (order as any).pickupOtpHash = hash;
      const vendor = await this.vendorModel.findById(order.vendor).populate('owner');
      phone = (vendor?.owner as any)?.phone;
    } else {
      order.deliveryOtpHash = hash;
      phone = (order.customer as any)?.phone;
    }

    if (!phone) throw new BadRequestException('Recipient phone number not found');

    await order.save();

    // Fallback: Just sending an SMS for now since Africa's Talking is removed.
    const msg = type === 'pickup'
      ? `Erranders Pickup Code for #${order.orderNumber}: ${otp}`
      : `Your Erranders Delivery Code for #${order.orderNumber} is: ${otp}. Do not share until delivery is complete.`;

    await this.notificationsService.sendSMS(phone, msg);

    return {
      success: true,
      message: 'OTP resent via SMS',
      method: 'sms'
    };
  }

  async trackOrder(orderNumber: string, email: string) {
    const order = await this.orderModel.findOne({ orderNumber })
      .populate('vendor', 'storeName businessType businessName address logo')
      .populate('customer', 'firstName lastName email phone')
      .populate('errander', 'firstName lastName phone vehicleType')
      .populate('items.product', 'name images')
      .populate('packs.items.product', 'name images');

    if (!order) throw new NotFoundException('Order not found');

    const customerEmail = (order.customer as any)?.email;

    if (customerEmail !== email) {
      throw new BadRequestException('Invalid email for this order number');
    }

    return order;
  }

  async cancelTrackedOrder(orderNumber: string, email: string) {
    const order = await this.trackOrder(orderNumber, email);

    const cancellableStatuses = [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.AWAITING_PAYMENT];
    if (!cancellableStatuses.includes(order.status)) {
      throw new BadRequestException(`Cannot cancel order that is already ${order.status}`);
    }

    const customerId = (order.customer?._id || order.customer).toString();
    const cancelled = await this.cancelOrder(order._id.toString(), customerId, 'Cancelled by customer via tracking portal');
    return { success: true, message: 'Order cancelled successfully', order: cancelled };
  }

  
  /**
   * Release the shop's money to the rider.
   *
   * The customer already paid the platform, so this is not new money — it moves the held reserve to the person who will stand at the counter and transfer it to the shop.
   * The rider records the shop's account first, because that is the account the money is going to, and the release is refused without it.
   */
  /**
   * The shop's receipt settles the difference.
   *
   * The order reserved an amount; the till charged something else. Charged less: the customer gets the difference back. Charged more: the customer is charged it, and if the
   * wallet cannot cover it the shortfall is recorded rather than swallowed. Nothing here guesses — the ninja enters the figure on the receipt.
   */
  async settleStoreReceipt(orderId: string, riderUserId: string, actualAmount: number, note?: string): Promise<any> {
    const order: any = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (!order.platformBuys) throw new BadRequestException('This is not a hosted-store order');
    if (order.hostedReceipt?.settledAt) throw new BadRequestException('This receipt has already been settled');

    const errander: any = await this.erranderModel.findOne({ user: new Types.ObjectId(riderUserId) }).select('_id').lean().exec();
    const assignedId = String(order.errander?._id || order.errander || '');
    if (!assignedId || (assignedId !== String(riderUserId) && assignedId !== String(errander?._id || ''))) {
      throw new BadRequestException('Only the assigned ninja can settle this receipt');
    }

    const actual = Math.max(0, Math.round(Number(actualAmount) || 0));
    if (actual <= 0) throw new BadRequestException('Enter what the shop actually charged');

    const reserved = Math.max(0, Number(order.storeCostReserve) || 0);
    const delta = actual - reserved;
    let refunded = 0;
    let charged = 0;
    const customerId = String(order.customer?._id || order.customer || '');

    if (delta < 0 && customerId) {
      refunded = Math.abs(delta);
      await this.walletsService.creditWallet(customerId, refunded, `Refund — shop charged less on #${order.orderNumber}`, String(order._id), `receipt_refund_${String(order._id)}`, 'refund');
    } else if (delta > 0 && customerId) {
      try {
        await this.walletsService.debitWallet(customerId, delta, `Shop charged more on #${order.orderNumber}`, 'payment');
        charged = delta;
      } catch {
        await this.walletsService.forceDebitWallet(customerId, delta, `Shop charged more on #${order.orderNumber}`);
        charged = delta;
      }
    }

    order.hostedReceipt = { actualAmount: actual, delta, refunded, charged, note: String(note || '').slice(0, 300), settledAt: new Date() };
    order.total = Math.max(0, Number(order.total || 0) + delta);
    order.statusHistory.push({
      status: order.status,
      timestamp: new Date(),
      note: delta === 0
        ? `Receipt matched the reserve (N${actual.toLocaleString()})`
        : delta < 0 ? `Shop charged N${actual.toLocaleString()}; N${refunded.toLocaleString()} refunded` : `Shop charged N${actual.toLocaleString()}; N${charged.toLocaleString()} charged`,
    });
    await order.save();

    if (customerId) {
      await this.notificationsService.sendNotification(customerId, {
        title: 'Shop receipt settled',
        message: delta === 0
          ? `The shop charged exactly what was reserved: N${actual.toLocaleString()}.`
          : delta < 0 ? `The shop charged N${actual.toLocaleString()}. N${refunded.toLocaleString()} has been refunded to your wallet.` : `The shop charged N${actual.toLocaleString()} — N${charged.toLocaleString()} was charged to your wallet.`,
        type: 'hosted_receipt',
        data: { orderId: String(order._id) },
      } as any).catch(() => undefined);
    }

    return { ok: true, actualAmount: actual, delta, refunded, charged };
  }

  /** The ninja names their fee for a hosted-store trip. The customer accepts or declines before any money moves. */
  async proposeHostedFee(orderId: string, riderUserId: string, amount: number): Promise<any> {
    const order: any = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (!order.platformBuys) throw new BadRequestException('This order is not a hosted-store trip');
    const hostedCfg = await this.settingModel.findOne({ key: 'custom_errand' }).lean().exec();
    const baseFee = Math.max(0, Number((hostedCfg as any)?.value?.hostedBaseErrandFee ?? 500) || 0);
    if (Number(amount) < baseFee) throw new BadRequestException(`The minimum fee for this trip is N${baseFee.toLocaleString()}`);
    if (order.erranderFeeProposal?.status === 'accepted') throw new BadRequestException('The fee is already agreed');

    const errander: any = await this.erranderModel.findOne({ user: new Types.ObjectId(riderUserId) }).select('_id').lean().exec();
    const assignedId = String(order.errander?._id || order.errander || '');
    if (!assignedId || (assignedId !== String(riderUserId) && assignedId !== String(errander?._id || ''))) {
      throw new BadRequestException('Only the assigned ninja can propose a fee');
    }

    order.erranderFeeProposal = { amount: Math.round(Number(amount)), status: 'pending', proposedAt: new Date() };
    await order.save();

    const customerId = String(order.customer?._id || order.customer || '');
    await this.notificationsService.sendNotification(customerId, {
      title: 'Your ninja proposed a fee',
      message: `N${Math.round(Number(amount)).toLocaleString()} to collect and pay this store. Accept to continue.`,
      type: 'hosted_fee_proposal',
      data: { orderId: String(order._id), amount: Math.round(Number(amount)) },
    } as any).catch(() => undefined);

    return { ok: true, proposal: order.erranderFeeProposal };
  }

  /** The customer answers the proposal; accepting locks the ninja's fee into the order total. */
  async respondHostedFee(orderId: string, customerId: string, accept: boolean): Promise<any> {
    const order: any = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (String(order.customer?._id || order.customer) !== String(customerId)) throw new BadRequestException('Not your order');
    if (order.erranderFeeProposal?.status !== 'pending') throw new BadRequestException('There is no fee waiting for an answer');

    const amount = Number(order.erranderFeeProposal.amount) || 0;
    order.erranderFeeProposal.status = accept ? 'accepted' : 'rejected';
    order.erranderFeeProposal.respondedAt = new Date();

    if (accept) {
      order.deliveryFee = amount;
      order.erranderPayout = amount;
      order.total = Math.max(0, Number(order.total) || 0) + amount;
      order.statusHistory.push({ status: order.status, timestamp: new Date(), note: `Ninja fee agreed at N${amount.toLocaleString()}` });
    }

    await order.save();

    if (order.errander) {
      const erranderDoc: any = await this.erranderModel.findById(order.errander).select('user').lean().exec();
      if (erranderDoc?.user) {
        await this.notificationsService.sendNotification(String(erranderDoc.user), {
          title: accept ? 'Fee accepted' : 'Fee declined',
          message: accept
            ? `N${amount.toLocaleString()} agreed for #${order.orderNumber}. Head to the store.`
            : `The customer declined N${amount.toLocaleString()} for #${order.orderNumber}. Propose another fee.`,
          type: 'hosted_fee_response',
          data: { orderId: String(order._id) },
        } as any).catch(() => undefined);
      }
    }

    return { ok: true, status: order.erranderFeeProposal.status, fee: amount };
  }

  /**
   * The ninja triggers payment to the shop. The money never enters the ninja's wallet: the platform pays the shop's account directly through Paystack.
   */
  async sendStorePayment(
    orderId: string,
    riderUserId: string,
    account: { bankCode: string; bankName: string; accountNumber: string; accountName: string },
  ): Promise<any> {
    const order: any = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (!order.platformBuys) throw new BadRequestException('This order is not a hosted-store trip');

    const errander: any = await this.erranderModel.findOne({ user: new Types.ObjectId(riderUserId) }).select('_id').lean().exec();
    const assignedId = String(order.errander?._id || order.errander || '');
    if (!assignedId || (assignedId !== String(riderUserId) && assignedId !== String(errander?._id || ''))) {
      throw new BadRequestException('Only the assigned ninja can pay this store');
    }
    if (order.storeTransfer?.reference) throw new BadRequestException('The store has already been paid for this order');
    if (order.erranderFeeProposal?.status !== 'accepted') throw new BadRequestException('Agree the ninja fee with the customer before paying the store');

    const bankCode = String(account?.bankCode || '').trim();
    const accountNumber = String(account?.accountNumber || '').replace(/\s+/g, '');
    const accountName = String(account?.accountName || '').trim();
    if (!bankCode || accountNumber.length < 10 || !accountName) throw new BadRequestException('Enter the bank, a valid account number and the account name');

    const amount = Math.max(0, Number(order.storeCostReserve) || 0);
    if (amount <= 0) throw new BadRequestException('Nothing to pay on this order');

    const recipient: any = await this.paystackService.createTransferRecipient({
      name: accountName,
      account_number: accountNumber,
      bank_code: bankCode,
    });

    const reference = `hosted_${String(order._id)}_${Date.now().toString(36)}`;
    await this.paystackService.initiateTransfer({
      amount,
      reference,
      recipient: recipient?.recipient_code,
      reason: `Payment to ${accountName} for order #${order.orderNumber}`,
    });

    const now = new Date();
    order.storeTransfer = { bankName: String(account.bankName || ''), accountNumber, accountName, amount, requestedAt: now, releasedAt: now, reference, status: 'sent' } as any;
    order.statusHistory.push({ status: order.status, timestamp: now, note: `N${amount.toLocaleString()} sent to ${accountName} (${accountMask(accountNumber)})` });
    await order.save();

    return { ok: true, amount, reference, accountName };
  }

  async requestCustomTopup(orderId: string, erranderId: string, amount: number): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate('customer');
    if (!order) throw new NotFoundException('Order not found');
    if (order.type !== OrderType.CUSTOM_ERRAND) throw new BadRequestException('Not a custom errand');
    if (order.errander?.toString() !== erranderId && order.errander?.toString() !== (await this.erranderModel.findOne({user: erranderId}))?._id.toString()) {
      throw new BadRequestException('Only assigned errander can request top-up');
    }
    if (amount <= 0) throw new BadRequestException('Amount must be positive');

    order.pendingTopupAmount = amount;
    await order.save();

    // Notify customer
    const customerId = order.customer?._id || order.customer;
    this.notificationsGateway.sendToUser(customerId.toString(), {
      type: 'CUSTOM_ERRAND_TOPUP_REQUEST',
      title: 'Action Required: Top-up Needed',
      body: `Your Errander needs an extra ₦${amount.toLocaleString()} to complete your errand.`,
      data: { orderId: order._id, amount }
    });

    // Notify customer via WhatsApp (Option 2: Single-trip top-up alert)
    try {
      const custDoc = await this.userModel.findById(customerId).select('firstName phone');
      if (custDoc?.phone) {
        const topupMsg = [
          `Hi ${custDoc.firstName || 'there'}, Erranders Bot here 👋`,
          '',
          `Your Errand Ninja is at the stall for order #${order.orderNumber}, and the real total came to ₦${amount.toLocaleString()} more than your estimate.`,
          '',
          'Tap below to approve the top-up so they can buy it now:',
          `https://www.erranders.org/dashboard/orders/${order._id}`,
          '',
          'Reply here if anything looks off 💬',
          '— Erranders Bot',
        ].join('\n');
        this.notificationsService.sendWhatsApp(custDoc.phone, topupMsg).catch(e => {
          this.logger.warn(`Failed to dispatch topup WhatsApp for #${order.orderNumber}: ${e.message}`);
        });
      }
    } catch (e: any) {
      this.logger.warn(`Error dispatching topup WhatsApp for #${order.orderNumber}: ${e.message}`);
    }

    return order;
  }

  async payCustomTopup(orderId: string, customerId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.type !== OrderType.CUSTOM_ERRAND) throw new BadRequestException('Not a custom errand');
    if ((order.customer?._id || order.customer)?.toString() !== customerId) throw new BadRequestException('Unauthorized');
    if (!order.pendingTopupAmount || order.pendingTopupAmount <= 0) throw new BadRequestException('No top-up pending');

    const amount = order.pendingTopupAmount;

    // Debit Wallet
    await this.walletsService.forceDebitWallet(
      customerId,
      amount,
      `Top-up for custom errand #${order.orderNumber}`
    );

    // Update order
    order.pendingTopupAmount = 0;
    if (order.customDetails) {
      order.customDetails.estimatedItemCost = (order.customDetails.estimatedItemCost || 0) + amount;
    }
    order.subtotal = (order.subtotal || 0) + amount;
    order.total = (order.total || 0) + amount;
    await order.save();

    // Notify errander
    const erranderProfile = await this.erranderModel.findById(order.errander);
    if (erranderProfile) {
      this.notificationsGateway.sendToUser(erranderProfile.user.toString(), {
        type: 'CUSTOM_ERRAND_TOPUP_PAID',
        title: 'Top-up Received',
        body: `The customer paid the extra ₦${amount.toLocaleString()}. You can now buy the item.`,
        data: { orderId: order._id }
      });

      // Notify errander via WhatsApp
      try {
        const riderDoc = await this.userModel.findById(erranderProfile.user).select('firstName phone');
        if (riderDoc?.phone) {
          const riderMsg = [
            `Hi ${riderDoc.firstName || 'there'}, Erranders Bot here 👋`,
            '',
            `The customer approved the extra ₦${amount.toLocaleString()} on order #${order.orderNumber}.`,
            'You are good to buy the item and head off 🛵',
            '',
            '— Erranders Bot',
          ].join('\n');
          this.notificationsService.sendWhatsApp(riderDoc.phone, riderMsg).catch(e => {
            this.logger.warn(`Failed to notify rider via WhatsApp for #${order.orderNumber}: ${e.message}`);
          });
        }
      } catch (e: any) {
        this.logger.warn(`Error notifying rider via WhatsApp for #${order.orderNumber}: ${e.message}`);
      }
    }

    return order;
  }

  async cancelCustomErrand(orderId: string, erranderId: string, reason: string, photoProof: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate('customer');
    if (!order) throw new NotFoundException('Order not found');
    if (order.type !== OrderType.CUSTOM_ERRAND) throw new BadRequestException('Not a custom errand');
    if (order.errander?.toString() !== erranderId && order.errander?.toString() !== (await this.erranderModel.findOne({user: erranderId}))?._id.toString()) {
      throw new BadRequestException('Only assigned errander can cancel');
    }

    if (!photoProof) throw new BadRequestException('Photo proof is required to cancel a custom errand');

    const customerId = (order.customer?._id || order.customer)?.toString();
    const deliveryFee = order.deliveryFee || 0;
    const refundAmount = (order.total || 0) - deliveryFee;

    // Refund Customer (Total Amount minus delivery fee)
    if (refundAmount > 0) {
      await this.walletsService.creditWallet(
        customerId,
        refundAmount,
        `Refund: Custom errand #${order.orderNumber} cancelled (Item Unavailable). Delivery fee retained.`,
        order._id.toString()
      );
    }

    // Payout Errander (Delivery Fee)
    if (deliveryFee > 0) {
      await this.walletsService.creditWallet(
        erranderId,
        deliveryFee,
        `Payout: Base fare for cancelled custom errand #${order.orderNumber}`,
        order._id.toString()
      );
    }
    
    order.cancellationPhotoProof = photoProof;

    // Mark Cancelled
    order.status = OrderStatus.CANCELLED;
    await order.save();

    // Free errander
    const erranderProfile = await this.erranderModel.findOne({ $or: [{ user: erranderId }, { _id: erranderId }] });
    if (erranderProfile) {
      if (erranderProfile.currentOrder?.toString() === orderId) {
        (erranderProfile as any).currentOrder = null;
        erranderProfile.status = ErranderStatus.AVAILABLE;
        await erranderProfile.save();
      }
    }

    // Notify customer
    this.notificationsGateway.sendToUser(customerId, {
      type: 'ORDER_CANCELLED',
      title: 'Errand Cancelled',
      body: `Your Errander cancelled the errand: ${reason}. You have been fully refunded ₦${refundAmount.toLocaleString()}.`,
      data: { orderId: order._id }
    });

    return order;
  }

  async acceptCustomErrand(orderId: string, erranderId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.type !== OrderType.CUSTOM_ERRAND) {
      throw new BadRequestException('Only custom errands can use this endpoint');
    }
    if (order.status !== OrderStatus.PENDING) {
      throw new BadRequestException('Order is no longer available');
    }

    const wallet = await this.walletsService.getWallet(erranderId);
    if (wallet && wallet.balance < -2000) {
      throw new BadRequestException('Your wallet balance is too low to accept cash/custom errands. Please top up your wallet.');
    }

    let errander = await this.erranderModel.findOne({
      user: new Types.ObjectId(erranderId),
    });

    if (!errander) {
      errander = await this.erranderModel.create({
        user: new Types.ObjectId(erranderId),
        status: ErranderStatus.OFFLINE,
      });
    }

    order.errander = errander.user;
    order.status = OrderStatus.AWAITING_PAYMENT;
    order.statusHistory.push({
      status: OrderStatus.AWAITING_PAYMENT,
      timestamp: new Date(),
      note: 'Errander accepted, awaiting student payment'
    });
    await order.save();

    // Broadcast order accepted so it is removed from the dispatch pool
    await this.redisService.publish('notification:broadcast:erranders', JSON.stringify({
      type: 'ORDER_ACCEPTED',
      data: { orderId: order._id.toString() }
    }));

    await this.notificationsService.sendNotification(order.customer.toString(), {
      title: 'Errand Accepted!',
      body: 'A rider has accepted your errand. Please make payment to confirm and open chat.',
      type: 'ORDER_AWAITING_PAYMENT',
      data: { orderId: order._id.toString() },
    });

    return order;
  }

  async payForCustomErrand(orderId: string, customerId: string, paymentReference: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate('errander');
    if (!order) throw new NotFoundException('Order not found');
    const orderCustomerId = ((order.customer as any)?._id || order.customer || '').toString();
    if (customerId !== 'SYSTEM' && orderCustomerId !== customerId.toString()) {
      throw new BadRequestException('Not your order');
    }

    // Idempotent: If order is already confirmed and paid, return safely
    if (order.status === OrderStatus.CONFIRMED && order.paymentStatus === PaymentStatus.PAID) {
      return order;
    }

    if (order.status !== OrderStatus.AWAITING_PAYMENT && order.status !== OrderStatus.NEGOTIATING) {
      throw new BadRequestException('Order is not awaiting payment');
    }

    const isAlreadyVerified = order.paymentStatus === PaymentStatus.PAID && order.paymentReference === paymentReference;
    if (!isAlreadyVerified) {
      const verification = await this.paystackService.verifyTransaction(paymentReference);
      if (verification?.status !== 'success') {
        throw new BadRequestException('Payment verification failed');
      }
      if (verification.amount < order.total - 5) {
        throw new BadRequestException('Payment amount mismatch');
      }
    }

    order.paymentReference = paymentReference;
    order.paymentStatus = PaymentStatus.PAID;
    order.status = OrderStatus.CONFIRMED;
    order.statusHistory.push({
      status: OrderStatus.CONFIRMED,
      timestamp: new Date(),
      note: 'Payment verified, order confirmed'
    });

    await order.save();

    // The money is in: only now does the shelf move.
    await this.applyStockDeduction(order).catch((e) =>
      this.logger.error(`Stock deduction failed for ${order.orderNumber}: ${e?.message || e}`),
    );

    // Handle Pooling
    if (order.intendedPoolId) {
      try {
        await this.joinPool(order.intendedPoolId.toString(), order._id.toString(), customerId);
      } catch (e) {
        this.logger.error(`Failed to securely join pool on payment confirmation: ${e}`);
      }
    } else if (order.intendsToCreatePool) {
      try {
        await this.createErrandPool(order._id.toString(), customerId, order.customDetails?.description?.substring(0, 50) || 'Custom Errand Pool');
      } catch (e) {
        this.logger.error(`Failed to securely create pool on payment confirmation: ${e}`);
      }
    }
    // Auto-payout vendor since payment is confirmed (moved to completeOrder)

    // Disburse custom errand item cost to the assigned errander
    // NOTE: Do NOT set itemCostDisbursementStatus to 'transferred' here.
    // It stays 'pending' until the errander explicitly pays the vendor
    // via the dispatch app's "Pay Vendor Now" flow (transferToVendor).
    if (order.type === OrderType.CUSTOM_ERRAND && order.errander) {
      const itemCost = (order.customDetails?.estimatedItemCost || 0) + (order.customDetails?.itemCostBuffer || 0);
      if (itemCost > 0) {
        order.itemCostTransferReference = `ITEM-${order.orderNumber}`;
        // itemCostDisbursementStatus remains 'pending' — set during order creation
        await order.save();
      }
    }

    // Auto-create initial chat message for the order
    try {
      const erranderUser: any = order.errander;
      if (erranderUser) {
        await this.chatService.createMessage({
          orderId: order._id.toString(),
          senderId: erranderUser._id.toString(),
          receiverId: customerId,
          message: `Hi! I'm ${erranderUser.firstName || 'your rider'} and I've locked in your custom errand #${order.orderNumber}. Let's discuss! 🚀`,
          messageType: 'text',
        });
      }
    } catch (err) {
      this.logger.error('Failed to auto-create initial chat message for custom errand:', err);
    }

    const erranderId = ((order.errander as any)?._id || order.errander)?.toString();
    if (erranderId) {
      await this.notificationsService.sendNotification(erranderId, {
        title: 'Payment Confirmed!',
        body: `Customer has paid for Order #${order.orderNumber}. You can now start the errand!`,
        type: 'ORDER_CONFIRMED',
        data: { orderId: order._id.toString() },
      });
    }

    // Broadcast status update in realtime to Redis & Sockets so Admin & Dispatch apps update immediately
    await this.notifyOrderStatusUpdate(order, OrderStatus.CONFIRMED, 'Payment verified, order confirmed');

    // Populate customer to get email
    const populatedOrder = await order.populate('customer');
    if (populatedOrder.customer && (populatedOrder.customer as any).email) {
      this.emailService.sendPaymentReceipt(
        (populatedOrder.customer as any).email,
        populatedOrder.total,
        populatedOrder.orderNumber,
        'card'
      );
      this.emailService.sendOrderConfirmation(
        (populatedOrder.customer as any).email,
        populatedOrder,
      );
    }

    // If it's a food order, notify the vendor
    if (populatedOrder.vendor) {
      const populatedVendor = await this.vendorModel.findById(populatedOrder.vendor).populate('owner');
      if (populatedVendor) {
        this.notificationsService.notifyVendor(populatedVendor, populatedOrder).catch(e => {
          this.logger.error(`Vendor notification cascade failed from payForCustomErrand: ${e.message}`);
        });
      }
    }

    return order;
  }

  async updateErrandFee(orderId: string, customerId: string, newFee: number): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.customer.toString() !== customerId.toString()) throw new BadRequestException('Not your order');
    if (order.isPooledErrand) throw new BadRequestException('Cannot modify fee for an order in a pool');
    if (order.paymentStatus === PaymentStatus.PAID) throw new BadRequestException('Order is already paid. Fee increases requiring a top-up are not supported yet.');
    if (order.status !== OrderStatus.PENDING && order.status !== OrderStatus.NEGOTIATING) {
      throw new BadRequestException('Cannot increase fee after acceptance or confirmation');
    }
    if (newFee <= order.deliveryFee) {
      throw new BadRequestException('New fee must be higher than current fee');
    }

    const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
    const commissionPercent = Number(errandSetting?.value?.customErrandCommissionPercentage ?? 20);
    const customerFixedFee = Number(errandSetting?.value?.customErrandCustomerFee ?? errandSetting?.value?.convenienceFee ?? 100);
    const ninjaCommission = Math.round(newFee * (commissionPercent / 100));
    const erranderPayout = Math.max(0, newFee - ninjaCommission);

    if (order.type === OrderType.CUSTOM_ERRAND) {
      const itemCost = order.customDetails?.estimatedItemCost || order.subtotal || 0;
      order.serviceFee = customerFixedFee;
      order.deliveryFee = newFee;
      order.erranderShare = erranderPayout;
      order.erranderPayout = erranderPayout;
      order.platformShare = customerFixedFee + ninjaCommission;
      order.total = itemCost + newFee + customerFixedFee;
    } else {
      const total = (order.total || 0) - (order.deliveryFee || 0) + newFee;
      order.serviceFee = 0;
      order.deliveryFee = newFee;
      order.erranderShare = erranderPayout;
      order.erranderPayout = erranderPayout;
      order.platformShare = ninjaCommission;
      order.total = total;
    }

    await order.save();

    await this.broadcastNewOrderToErranders(order);
    return order;
  }

  async placeBid(orderId: string, erranderId: string, amount: number): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate('bids.errander');
    if (!order) throw new NotFoundException('Order not found');
    if (order.isPooledErrand) throw new BadRequestException('Bidding is disabled for pooled errands');
    if (![OrderStatus.PENDING, OrderStatus.NEGOTIATING].includes(order.status as any)) throw new BadRequestException('Order is no longer accepting bids');

    // Find all bids for this errander and get the index of the most recent one
    let existingBidIndex = -1;
    let latestTimestamp = 0;
    order.bids.forEach((b, index) => {
      if (b.errander._id.toString() === erranderId.toString()) {
        const ts = new Date(b.timestamp).getTime();
        if (ts > latestTimestamp) {
          latestTimestamp = ts;
          existingBidIndex = index;
        }
      }
    });
    if (existingBidIndex >= 0) {
      // update bid
      order.bids[existingBidIndex].amount = amount;
      order.bids[existingBidIndex].timestamp = new Date();
    } else {
      order.bids.push({
        errander: new Types.ObjectId(erranderId),
        amount,
        status: 'pending',
        timestamp: new Date()
      });
    }

    if (order.status === 'pending') {
      order.status = 'negotiating' as any;
    }

    await order.save();
    const populatedOrder = await this.orderModel.findById(order._id).populate('bids.errander');

    await this.notificationsService.sendNotification(order.customer.toString(), {
      title: 'New Bid Received',
      body: `A rider has proposed a counter-offer of ₦${amount} for your errand.`,
      type: 'ORDER_BIDS_UPDATE',
      data: { orderId: order._id.toString() },
    });

    // Trigger webhook for barter transactions
    const barterTxId = order.barterTransactionId || (order.customDetails?.description?.match(/\[Barter Tx ID:\s*([^\]\s]+)\]/)?.[1]);
    if (barterTxId) {
      // Find the bid ID (either updated or newly added)
      let latestTs = 0;
      let bidObj: any = null;
      order.bids.forEach(b => {
        if (b.errander.toString() === erranderId.toString()) {
          const ts = new Date(b.timestamp).getTime();
          if (ts > latestTs) {
            latestTs = ts;
            bidObj = b;
          }
        }
      });
      const bidIdStr = bidObj ? bidObj._id.toString() : '';

      const rawBase = (process.env.BARTER_API_URL || 'https://barter-backend-api.erranders.org/api/v1').trim();
      const cleanBase = rawBase.replace(/\/+$/, '');
      const finalBase = cleanBase.endsWith('/api/v1') ? cleanBase : `${cleanBase}/api/v1`;
      const webhookUrl = `${finalBase}/escrow/webhook/negotiation`;
      const apiKey = (process.env.BARTER_API_KEY || process.env.BARTER_SECRET_KEY || 'barter_secret_123').trim();

      try {
        const res = await fetch(webhookUrl, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'x-api-key': apiKey },
          body: JSON.stringify({
            barterTransactionId: barterTxId.trim(),
            orderId: order._id.toString(),
            bidId: bidIdStr,
            proposedFee: amount
          })
        });
        const text = await res.text();
        this.logger.log(`Barter Webhook Response: ${res.status} - ${text}`);
      } catch (e) {
        this.logger.error(`Failed to notify barter about negotiation at ${webhookUrl}: ${e.message}`, e.stack);
      }
    }

    return populatedOrder as Order;
  }
  async setOrderDisputed(orderId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    
    order.status = OrderStatus.DISPUTED;
    await order.save();
    
    await this.notificationsService.sendNotification(order.customer.toString(), {
      title: 'Order Disputed',
      body: `Your order #${order.orderNumber} is now in dispute.`,
      type: 'ORDER_STATUS_UPDATE',
      data: { orderId: order._id.toString() },
    });

    if (order.errander) {
      await this.notificationsService.sendNotification(order.errander.toString(), {
        title: 'Order Disputed',
        body: `Order #${order.orderNumber} is now in dispute.`,
        type: 'ORDER_STATUS_UPDATE',
        data: { orderId: order._id.toString() },
      });
    }

    return order;
  }

  async counterBid(orderId: string, bidId: string, userId: string, amount: number, role: 'student' | 'errander'): Promise<any> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (![OrderStatus.PENDING, OrderStatus.NEGOTIATING].includes(order.status as any)) throw new BadRequestException('Order is no longer accepting bids');

    let deliveryBid = await this.deliveryBidModel.findById(bidId).populate('rider');
    let targetUserId: string;
    let populatedBid: any;

    if (deliveryBid && deliveryBid.order.toString() === orderId) {
      if (role === 'errander' && deliveryBid.rider._id.toString() !== userId.toString()) {
        throw new BadRequestException('Not your bid');
      }



      if (!deliveryBid.originalAmount) {
        deliveryBid.originalAmount = deliveryBid.bidAmount;
      }

      deliveryBid.bidAmount = amount;
      deliveryBid.status = DeliveryBidStatus.COUNTER_OFFER;
      deliveryBid.lastNegotiatorRole = role;

      await deliveryBid.save();
      populatedBid = await this.deliveryBidModel.findById(deliveryBid._id).populate('rider', 'firstName lastName avatar phone').lean();
      targetUserId = role === 'student' ? populatedBid!.rider._id || populatedBid!.rider : order.customer;
    } else {
      // Fallback: check embedded order.bids array
      await order.populate('bids.errander');
      const embeddedBid = order.bids?.find(b => b._id.toString() === bidId);
      if (!embeddedBid) throw new NotFoundException('Bid not found');

      if (role === 'errander' && embeddedBid.errander._id.toString() !== userId.toString()) {
        throw new BadRequestException('Not your bid');
      }

      embeddedBid.amount = amount;
      embeddedBid.status = 'counter_offer';
      embeddedBid.lastNegotiatorRole = role;
      
      await order.save();
      populatedBid = embeddedBid;
      targetUserId = role === 'student' ? embeddedBid.errander._id || embeddedBid.errander : order.customer;
    }

    // Notify the other party
    await this.notificationsService.sendNotification(targetUserId.toString(), {
      title: 'Offer Countered',
      body: `The ${role} has proposed a new price of ₦${amount}.`,
      type: 'BID_COUNTERED',
      data: { orderId: order._id.toString() },
    });

    // Broadcast the counter offer to the negotiation room
    await this.redisService.publish('notification:broadcast:negotiation', JSON.stringify({
      orderId,
      type: 'BID_COUNTERED',
      bid: populatedBid
    }));

    return deliveryBid;
  }
  async rejectBid(orderId: string, bidId: string, customerId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.customer.toString() !== customerId.toString()) throw new BadRequestException('Not your order');

    let deliveryBid = await this.deliveryBidModel.findById(bidId).populate('rider');
    if (!deliveryBid || deliveryBid.order.toString() !== orderId) {
      throw new NotFoundException('Bid not found');
    }
    if (deliveryBid.status !== DeliveryBidStatus.PENDING && deliveryBid.status !== DeliveryBidStatus.COUNTER_OFFER) {
      throw new BadRequestException('Bid is not pending or in counter-offer state');
    }

    deliveryBid.status = DeliveryBidStatus.REJECTED;
    await deliveryBid.save();

    // Notify the errander that their bid was rejected
    if (deliveryBid.rider) {
      const riderUserId = (deliveryBid.rider as any)?._id?.toString() || deliveryBid.rider.toString();
      await this.notificationsService.sendNotification(riderUserId, {
        title: 'Offer Declined',
        body: `Your offer of ₦${deliveryBid.bidAmount} was declined by the student.`,
        type: 'ORDER_BIDS_UPDATE',
        data: { orderId: order._id.toString() },
      });

      // Also broadcast to the negotiation room so UI updates
      await this.redisService.publish('notification:broadcast:negotiation', JSON.stringify({
        orderId,
        type: 'BID_REJECTED',
        bid: deliveryBid
      }));
    }

    return order;
  }

  async getMyBid(orderId: string, erranderId: string): Promise<any> {
    const deliveryBid = await this.deliveryBidModel
      .findOne({ order: new Types.ObjectId(orderId), rider: new Types.ObjectId(erranderId) })
      .populate('rider', 'firstName lastName phone avatar')
      .sort({ createdAt: -1 });

    if (deliveryBid) {
      return deliveryBid;
    }

    // Fallback to legacy embedded bids if necessary
    const order = await this.orderModel.findById(orderId);
    if (order && order.bids && order.bids.length > 0) {
      // Find all bids for this errander and return the most recent one
      const erranderBids = order.bids.filter(b => b.errander.toString() === erranderId);
      if (erranderBids.length > 0) {
        // Sort by timestamp descending
        erranderBids.sort((a, b) => new Date(b.timestamp).getTime() - new Date(a.timestamp).getTime());
        return erranderBids[0];
      }
    }

    return null;
  }

  async acceptBid(orderId: string, bidId: string, userId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.isPooledErrand) throw new BadRequestException('Cannot accept bids for pooled errands');
    /*
     * A Barter errand is paid on the Declutter side: escrow takes the money once the negotiation closes, so the
     * marketplace order is never "paid" itself. Refusing the accept here was blocking every declutter delivery,
     * because the order had already been marked paid by the earlier flow.
     */
    if (order.paymentStatus === PaymentStatus.PAID && !(order as any).isBarter) {
      throw new BadRequestException('Order is already paid. Accepting higher bids requires top-up, which is not supported yet.');
    }
    if (![OrderStatus.PENDING, OrderStatus.NEGOTIATING].includes(order.status as any)) throw new BadRequestException('Order is no longer accepting bids');

    // Try DeliveryBid collection first (used by NegotiationService/NegotiationGateway)
    let deliveryBid = await this.deliveryBidModel.findById(bidId).populate('rider');
    let riderUserId: string;
    let newFee: number;

    if (deliveryBid && deliveryBid.order.toString() === orderId) {
      // Check permissions: either the customer accepts, or the rider accepts a student's counter
      const isCustomer = order.customer.toString() === userId.toString();
      const isRider = deliveryBid.rider._id.toString() === userId.toString();

      if (!isCustomer && !isRider) {
        throw new BadRequestException('Not authorized to accept this bid');
      }



      // Found in DeliveryBid collection
      if (deliveryBid.status !== DeliveryBidStatus.PENDING && deliveryBid.status !== DeliveryBidStatus.COUNTER_OFFER) {
        throw new BadRequestException('Bid is not pending or in counter-offer state');
      }

      deliveryBid.status = DeliveryBidStatus.ACCEPTED;
      await deliveryBid.save();

      // Reject all other delivery bids
      await this.deliveryBidModel.updateMany(
        { order: new Types.ObjectId(orderId), _id: { $ne: deliveryBid._id } },
        { $set: { status: DeliveryBidStatus.REJECTED } }
      );

      riderUserId = (deliveryBid.rider as any)?._id?.toString() || deliveryBid.rider.toString();
      newFee = deliveryBid.bidAmount;
    } else {
      // Fallback: check embedded order.bids array
      await order.populate('bids.errander');
      const embeddedBid = order.bids?.find(b => b._id.toString() === bidId);
      if (!embeddedBid) throw new NotFoundException('Bid not found');
      if (embeddedBid.status !== 'pending' && embeddedBid.status !== 'counter_offer') {
        throw new BadRequestException('Bid is not pending or in counter-offer state');
      }

      order.bids.forEach(b => {
        if (b._id.toString() === bidId) b.status = 'accepted';
        else b.status = 'rejected';
      });

      riderUserId = embeddedBid.errander?._id?.toString() || embeddedBid.errander?.toString();
      newFee = embeddedBid.amount;
    }

    // Calculate commission
    if (order.type === OrderType.CUSTOM_ERRAND) {
      const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const commissionPercent = Number(errandSetting?.value?.customErrandCommissionPercentage ?? 20);
      const customerFixedFee = Number(errandSetting?.value?.customErrandCustomerFee ?? errandSetting?.value?.convenienceFee ?? 100);
      const ninjaCommission = Math.round(newFee * (commissionPercent / 100));
      const erranderPayout = Math.max(0, newFee - ninjaCommission);
      const itemCost = order.customDetails?.estimatedItemCost || order.subtotal || 0;

      order.serviceFee = customerFixedFee;
      order.deliveryFee = newFee;
      order.erranderShare = erranderPayout;
      order.erranderPayout = erranderPayout;
      order.platformShare = customerFixedFee + ninjaCommission;
      order.total = itemCost + newFee + customerFixedFee;
    } else {
      const baseTotal = order.total - (order.proposedDeliveryFee || order.deliveryFee || 0);
      const total = baseTotal + newFee;
      const errandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const commissionPercent = Number(errandSetting?.value?.customErrandCommissionPercentage ?? 20);
      const commissionAmount = Math.round(newFee * (commissionPercent / 100));
      const erranderShare = newFee - commissionAmount;

      order.serviceFee = 0;
      order.deliveryFee = newFee;
      order.erranderShare = erranderShare;
      order.erranderPayout = erranderShare;
      order.platformShare = commissionAmount;
      order.total = total;
    }

    // Trigger webhook for barter transactions
    if (order.type === 'custom_errand' && order.customDetails?.description?.includes('[Barter Tx ID:')) {
      const match = order.customDetails.description.match(/\[Barter Tx ID: (.+)\]/);
      if (match) {
        const barterTxId = match[1];
        try {
          const res = await fetch(`${process.env.BARTER_API_URL || 'http://localhost:3100/api/v1'}/escrow/webhook/negotiation/accept`, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'x-api-key': process.env.BARTER_API_KEY || '' },
            body: JSON.stringify({
              barterTransactionId: barterTxId,
              orderId: order._id.toString(),
              bidId,
              finalFee: newFee
            })
          });
          const text = await res.text();
          this.logger.log(`Barter Webhook (Accept) Response: ${res.status} - ${text}`);
        } catch (e) {
          this.logger.error('Failed to notify barter about accept', e);
        }
      }
    }

    // Assign the errander
    let errander = await this.erranderModel.findOne({ user: new Types.ObjectId(riderUserId) });
    if (!errander) {
      errander = await this.erranderModel.create({
        user: new Types.ObjectId(riderUserId),
        status: 'OFFLINE',
      });
    }

    order.errander = errander.user;
    order.status = OrderStatus.AWAITING_PAYMENT;
    order.statusHistory.push({
      status: OrderStatus.AWAITING_PAYMENT,
      timestamp: new Date(),
      note: `Customer accepted a counter-offer bid of ₦${newFee}, awaiting payment`
    });

    await order.save();
    this.logger.log(`acceptBid() order=${orderId} bid=${bidId} newFee=${newFee} total=${order.total} accepted`);

    // Broadcast order accepted so it is removed from the dispatch pool
    await this.redisService.publish('notification:broadcast:erranders', JSON.stringify({
      type: 'ORDER_ACCEPTED',
      data: {
        orderId: order._id.toString(),
        winningUserId: riderUserId
      }
    }));

    const populatedOrder = await this.orderModel.findById(order._id)
      .populate('customer', 'firstName lastName email phone avatar')
      .populate('errander', 'firstName lastName phone avatar vehicleType');

    const isCustomerAccepting = order.customer.toString() === userId.toString();

    // Notify the accepted errander
    await this.notificationsService.sendNotification(riderUserId, {
      title: 'Offer Accepted!',
      body: isCustomerAccepting ? `The student accepted your offer, currently awaiting payment` : `You accepted the student's counter-offer. Awaiting payment.`,
      type: 'ORDER_BID_ACCEPTED',
      data: { orderId: order._id.toString() },
    });

    // Notify customer to refresh
    await this.notificationsService.sendNotification(order.customer.toString(), {
      title: 'Errand Accepted!',
      body: isCustomerAccepting ? 'You have accepted a bid. Please make payment to confirm and open chat.' : 'The rider accepted your counter-offer. Please make payment to confirm.',
      type: 'ORDER_ACCEPTED',
      data: { orderId: order._id.toString() },
    });

    // Emit socket event to the negotiation room so the other party navigates
    await this.redisService.publish('notification:broadcast:negotiation', JSON.stringify({
      orderId: order._id.toString(),
      type: 'BID_ACCEPTED_DIRECTLY',
      payload: {
        orderId: order._id.toString(),
        winningUserId: riderUserId
      }
    }));

    return populatedOrder as Order;
  }

  async markCustomErrandAsPaid(orderId: string, customerId: string, proofOfPayment?: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate('errander');
    if (!order) throw new NotFoundException('Order not found');
    if (order.customer.toString() !== customerId.toString()) throw new BadRequestException('Not your order');
    if (order.status !== OrderStatus.AWAITING_PAYMENT) {
      throw new BadRequestException('Order is not awaiting payment');
    }

    if (proofOfPayment) {
      if (!order.customDetails) {
        // @ts-ignore - bypassing strict type check for partial update
        order.customDetails = {};
      }
      // @ts-ignore
      order.customDetails.proofOfPayment = proofOfPayment;
    }

    order.status = OrderStatus.AWAITING_PAYMENT_CONFIRMATION;
    order.statusHistory.push({
      status: OrderStatus.AWAITING_PAYMENT_CONFIRMATION,
      timestamp: new Date(),
      note: 'Student marked custom errand as paid via P2P transfer.'
    });

    await order.save();

    if (order.errander) {
      const erranderIdStr = (order.errander as any)._id ? (order.errander as any)._id.toString() : order.errander.toString();
      await this.notificationsService.sendNotification(erranderIdStr, {
        title: 'Payment Sent!',
        body: `Student marked Order #${order.orderNumber} as paid. Please verify the transfer in your bank app.`,
        type: 'ORDER_AWAITING_PAYMENT_CONFIRMATION',
        data: { orderId: order._id.toString() },
      });

      // Emit real-time status update to errander
      try {
        await this.notifyOrderStatusUpdate(order, OrderStatus.AWAITING_PAYMENT_CONFIRMATION, 'Payment sent via P2P');
      } catch (e) {
        this.logger.error(`Failed to emit socket status update for order ${order._id}: ${e.message}`);
      }
    }

    return order;
  }

  /**
   * Take the goods off the shelf, once, when the order is paid.
   *
   * Called from every payment confirmation path and guarded by `stockDeducted`, so a retried callback or a double webhook cannot deduct twice. Unpaid orders never
   * reach here: an abandoned checkout leaves the shelf untouched.
   */
  private async applyStockDeduction(order: any): Promise<void> {
    if (!order || order.stockDeducted) return;

    const vendorId = order.vendor?._id || order.vendor;
    const vendor = await this.vendorModel.findById(vendorId).select('category vendorType').lean().exec();
    const isPharmacy = vendor && (
      String((vendor as any).category || '').toLowerCase() === 'pharmacy' ||
      String((vendor as any).vendorType || '').toLowerCase() === 'pharmacy'
    );

    // Only pharmacies hold base-unit stock today; other vendors are marketplaces, not shelves.
    if (!isPharmacy) {
      await this.orderModel.updateOne({ _id: order._id }, { $set: { stockDeducted: true } }).catch(() => undefined);
      return;
    }

    const items = order.items?.length ? order.items : (order.packs || []).flatMap((pack: any) => pack.items || []);
    const ids = items.map((i: any) => i.product || i.productId).filter(Boolean);
    const products = await this.productModel.find({ _id: { $in: ids } }).lean().exec();
    const productMap = products.reduce((acc: any, p: any) => ({ ...acc, [String(p._id)]: p }), {});

    for (const item of items) {
      const pData: any = productMap[String(item.product || item.productId)];
      if (!pData) continue;

      const perPack = Math.max(1, Number(pData.unitsPerPack) || 1);
      const quantity = Math.max(1, Number(item.quantity) || 1);
      const unit = String(item.unit || pData.saleUnit || 'pack');
      const unitsSold = unit === 'pack' ? quantity * perPack : quantity;
      const variantLabel = String(item.variant || '').trim();

      if (variantLabel && Array.isArray(pData.variants) && pData.variants.length) {
        const variant = pData.variants.find((v: any) => String(v.label) === variantLabel);
        if (!variant || variant.stockUnits === null || variant.stockUnits === undefined || variant.stockUnits < 0) continue;

        const moved = await this.productModel.updateOne(
          { _id: pData._id, variants: { $elemMatch: { label: variantLabel, stockUnits: { $gte: unitsSold } } } },
          { $inc: { 'variants.$.stockUnits': -unitsSold } },
        ).catch(() => undefined);

        if (moved?.modifiedCount) {
          await (this.productModel.db as any).collection('stockmovements').insertOne({
            vendor: pData.vendor,
            product: pData._id,
            productName: pData.name,
            variant: variantLabel,
            delta: -unitsSold,
            before: Number(variant.stockUnits),
            after: Number(variant.stockUnits) - unitsSold,
            reason: 'sale',
            orderId: String(order._id),
            createdAt: new Date(),
            updatedAt: new Date(),
          }).catch(() => undefined);
        }
        continue;
      }

      const known = pData.stockUnits;
      if (known === null || known === undefined || Number(known) < 0) continue;

      const moved = await this.productModel.updateOne(
        { _id: pData._id, stockUnits: { $gte: unitsSold } },
        { $inc: { stockUnits: -unitsSold } },
      ).catch(() => undefined);

      if (moved?.modifiedCount) {
        await this.productModel.updateOne(
          { _id: pData._id },
          { $set: { stockQuantity: Math.floor(Math.max(0, Number(known) - unitsSold) / perPack) } },
        ).catch(() => undefined);

        await (this.productModel.db as any).collection('stockmovements').insertOne({
          vendor: pData.vendor,
          product: pData._id,
          productName: pData.name,
          delta: -unitsSold,
          before: Number(known),
          after: Number(known) - unitsSold,
          reason: 'sale',
          orderId: String(order._id),
          createdAt: new Date(),
          updatedAt: new Date(),
        }).catch(() => undefined);
      }
    }

    await this.orderModel.updateOne({ _id: order._id }, { $set: { stockDeducted: true } }).catch(() => undefined);
  }

  async confirmCustomErrandPayment(orderId: string, erranderId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.errander?.toString() !== erranderId.toString()) throw new BadRequestException('Not the assigned rider');

    order.paymentStatus = PaymentStatus.PAID;
    order.status = OrderStatus.CONFIRMED;
    order.statusHistory.push({
      status: OrderStatus.CONFIRMED,
      timestamp: new Date(),
      note: 'Errander confirmed receipt of P2P transfer. Order confirmed.'
    });

    await order.save();
    await this.applyStockDeduction(order).catch((e) =>
      this.logger.error(`Stock deduction failed for ${order.orderNumber}: ${e?.message || e}`),
    );

    // Deduct platform fees from Errander's wallet
    const calculatedPlatformShare = order.platformShare || ((order.serviceFee || 0) + (order.deliveryFee ? order.deliveryFee * 0.20 : 0));
    const platformRevenue = calculatedPlatformShare + (order.transferFee || 0);
    if (platformRevenue > 0) {
      await this.walletsService.forceDebitWallet(
        erranderId,
        platformRevenue,
        `Platform fee for direct P2P transfer (Order #${order.orderNumber})`
      );
    }

    await order.save();

    // Handle Pooling for P2P confirmed payment
    const customerId = order.customer.toString();
    if (order.intendedPoolId) {
      try {
        await this.joinPool(order.intendedPoolId.toString(), order._id.toString(), customerId);
      } catch (e) {
        this.logger.error(`Failed to securely join pool on P2P payment confirmation: ${e}`);
      }
    } else if (order.intendsToCreatePool) {
      try {
        await this.createErrandPool(order._id.toString(), customerId, order.customDetails?.description?.substring(0, 50) || 'Custom Errand Pool');
      } catch (e) {
        this.logger.error(`Failed to securely create pool on P2P payment confirmation: ${e}`);
      }
    }

    await this.notificationsService.sendNotification(order.customer.toString(), {
      title: 'Payment Confirmed!',
      body: `The rider confirmed your payment. Your errand is now active.`,
      type: 'ORDER_CONFIRMED',
      data: { orderId: order._id.toString() },
    });

    try {
      await this.notifyOrderStatusUpdate(order, OrderStatus.CONFIRMED, 'Payment confirmed');
    } catch (e) {
      this.logger.error(`Failed to emit socket status update: ${e.message}`);
    }

    return order;
  }

  async calculateDynamicFee(vendorId: string, customerId: string, deliveryAddress: string, deliveryLocationStr?: string, isWithinLuth?: boolean): Promise<number> {
    let fallbackFee = 350;
    try {
      // Fetch base delivery fee from admin system settings
      const customErrandSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const baseFare = customErrandSetting?.value?.baseFee || 350;
      fallbackFee = baseFare;

      const vendor = await this.vendorModel.findById(vendorId);
      if (!vendor) return fallbackFee;

      let user: any = null;
      if (customerId) {
        user = await this.userModel.findById(customerId);
      }

      const vendorLocation = vendor.location?.coordinates;
      let customerLocation = user?.location?.coordinates;

      if (deliveryLocationStr) {
        try {
          const parsed = JSON.parse(deliveryLocationStr);
          if (parsed && parsed.coordinates) {
            customerLocation = parsed.coordinates;
          }
        } catch (e) {
          this.logger.warn(`Failed to parse deliveryLocationStr: ${deliveryLocationStr}`);
        }
      }

      // Check if vendor location is missing or default [0,0]
      if (!vendorLocation || (vendorLocation[0] === 0 && vendorLocation[1] === 0)) {
        // Try geocoding vendor address
        if (vendor.address) {
          try {
            const geocoded = await this.mapboxService.geocode(vendor.address);
            if (geocoded) {
              vendor.location = { type: 'Point', coordinates: geocoded };
              await this.vendorModel.updateOne(
                { _id: vendor._id },
                { $set: { location: { type: 'Point', coordinates: geocoded } } }
              );
            }
          } catch (err: any) {
            this.logger.warn(`Failed to geocode/save vendor location: ${err.message}`);
          }
        }
      }

      // Check if customer location is missing or default [0,0]
      if (!customerLocation || (customerLocation[0] === 0 && customerLocation[1] === 0)) {
        if (deliveryAddress) {
          try {
            const geocoded = await this.mapboxService.geocode(deliveryAddress);
            if (geocoded) {
              customerLocation = geocoded;
              if (user) {
                user.location = { type: 'Point', coordinates: geocoded };
                user.deliveryAddress = deliveryAddress;
                await this.userModel.updateOne(
                  { _id: user._id },
                  { $set: { location: { type: 'Point', coordinates: geocoded }, deliveryAddress } }
                );
              }
            }
          } catch (err: any) {
            this.logger.warn(`Failed to geocode/save user location: ${err.message}`);
          }
        }
      }

      const vCoords = vendor.location?.coordinates;

      // Check if customer is within CMUL/LUTH Idi-Araba Campus (Flat Rate)
      let isCMUL = false;
      if (customerLocation && customerLocation[0] !== 0 && customerLocation[1] !== 0) {
        const [lng, lat] = customerLocation;
        const isWithinLat = lat >= 6.440000 && lat <= 6.530000;
        const isWithinLng = lng >= 3.340000 && lng <= 3.400000;
        if (isWithinLat && isWithinLng) {
          // Broad box verification
        }
      }

      if (isWithinLuth) {
        isCMUL = true;
      } else {
        // String fallback because Mapbox coordinates for Nigerian institutions can be wildly inaccurate
        const addrLower = (deliveryAddress || '').toLowerCase();
        if (
          addrLower.includes('college of medicine') ||
          addrLower.includes('luth') ||
          addrLower.includes('lagos university teaching hospital') ||
          addrLower.includes('idi araba') ||
          addrLower.includes('idi-araba') ||
          addrLower.includes('cmul') ||
          addrLower.includes('medilag') ||
          addrLower.includes('unilag') ||
          addrLower.includes('block') ||
          addrLower.includes('hostel') ||
          addrLower.includes('hall')
        ) {
          isCMUL = true;
        }
      }

      if (isCMUL) {
        return baseFare;
      }

      if (vCoords && vCoords[0] !== 0 && customerLocation && customerLocation[0] !== 0) {
        const distanceKm = await this.mapboxService.getDrivingDistance(
          vCoords as [number, number],
          customerLocation as [number, number]
        );

        if (distanceKm !== null) {
          // Cap delivery fee at ₦1,500 max. If distance is unreasonably high (>30km), fallback to base fare.
          if (distanceKm > 30) {
            return baseFare;
          }
          const extraDist = Math.max(0, distanceKm - 1);
          let fee = baseFare + (extraDist * 100);
          return Math.min(1500, Math.round(fee));
        }
      }

      return fallbackFee;
    } catch (error: any) {
      this.logger.error(`Error in calculateDynamicFee for vendor=${vendorId}: ${error.message}`, error.stack);
      return fallbackFee;
    }
  }

  /**
   * Errander submits the actual item cost after purchasing items.
   * Triggers reconciliation flow: if actual < estimated, refund is calculated.
   */
  async submitReconciliation(
    orderId: string,
    erranderId: string,
    data: { actualItemCost: number; receiptImage?: string; note?: string },
  ): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.type !== OrderType.CUSTOM_ERRAND) {
      throw new BadRequestException('Reconciliation is only available for custom errands');
    }
    const erranderProfile = await this.erranderModel.findOne({ user: erranderId });
    if (!erranderProfile) {
      throw new BadRequestException('Errander profile not found');
    }

    if (!order.errander || (order.errander.toString() !== erranderProfile._id.toString() && order.errander.toString() !== erranderProfile.user.toString())) {
      throw new BadRequestException('Only the assigned errander can submit reconciliation');
    }
    if (order.reconciliationStatus === 'approved') {
      throw new BadRequestException('Reconciliation has already been approved');
    }
    if (!data.actualItemCost || data.actualItemCost < 0) {
      throw new BadRequestException('Actual item cost must be a positive number');
    }

    const estimatedCost = order.customDetails?.estimatedItemCost || 0;
    const itemCostBuffer = order.customDetails?.itemCostBuffer || 0;
    const expectedWithBuffer = estimatedCost + itemCostBuffer + (order.deliveryFee || 0) + (order.serviceFee || 0);
    const bufferPaid = Math.abs((order.total || 0) - expectedWithBuffer) < 1;
    const totalHeldByRider = estimatedCost + (bufferPaid ? itemCostBuffer : 0);
    const difference = totalHeldByRider - data.actualItemCost;

    order.actualItemCost = data.actualItemCost;
    order.receiptImage = data.receiptImage || '';
    order.reconciliationNote = data.note || '';
    order.reconciliationStatus = 'submitted';
    order.reconciliationSubmittedAt = new Date();
    order.refundAmount = difference > 0 ? difference : 0;
    order.shortfallAmount = difference < 0 ? Math.abs(difference) : 0;

    await order.save();

    // Notify customer about reconciliation
    const customerId = order.customer?._id || order.customer;
    if (customerId) {
      const message = difference > 0
        ? `Your Errand Ninja submitted the actual cost of ₦${data.actualItemCost.toLocaleString()} for order #${order.orderNumber}. Since you paid a total of ₦${totalHeldByRider.toLocaleString()} (Estimate + Buffer), you will receive a refund of ₦${difference.toLocaleString()} once approved.`
        : difference < 0
          ? `Your Errand Ninja submitted the actual cost of ₦${data.actualItemCost.toLocaleString()} for order #${order.orderNumber}. The item cost exceeded your estimate + buffer by ₦${Math.abs(difference).toLocaleString()}. The rider covered the difference.`
          : `Your Errand Ninja confirmed the actual item cost exactly matches your estimated total of ₦${totalHeldByRider.toLocaleString()} (Estimate + Buffer). Please approve.`;

      try {
        await this.notificationsService.sendNotification(customerId.toString(), {
          type: 'ORDER_UPDATE',
          title: 'Item Cost Reconciliation',
          body: message,
          data: { orderId: order._id, orderNumber: order.orderNumber, refundAmount: order.refundAmount },
        });
        this.notificationsGateway.sendToUser(customerId.toString(), {
          title: 'Item Cost Reconciliation',
          body: message,
          type: 'RECONCILIATION_SUBMITTED',
          data: {
            orderId: order._id,
            orderNumber: order.orderNumber,
            actualItemCost: data.actualItemCost,
            estimatedItemCost: estimatedCost,
            refundAmount: order.refundAmount,
          }
        });
      } catch (e) {
        this.logger.warn(`Failed to notify customer about reconciliation: ${e}`);
      }

      // WhatsApp as well: the customer has to act on this before the rider can be paid or refunded.
      try {
        const custDoc: any = await this.userModel.findById(customerId).select('firstName whatsappNumber phone');
        const custPhone = this.phoneOf(custDoc);
        if (custPhone) {
          await this.notificationsService.sendWhatsApp(
            custPhone,
            [
              `Hi ${custDoc?.firstName || 'there'}, Erranders Bot here 🤖`,
              '',
              `*Your rider has submitted the real cost for order #${order.orderNumber}.*`,
              '',
              `Estimated: ₦${estimatedCost.toLocaleString()}`,
              `Actual: ₦${data.actualItemCost.toLocaleString()}`,
              difference > 0
                ? `Refund to you: ₦${difference.toLocaleString()}`
                : difference < 0
                  ? `Extra covered by the rider: ₦${Math.abs(difference).toLocaleString()}`
                  : 'No difference to settle.',
              '',
              data.note ? `Rider note: "${data.note}"` : '',
              `Approve it here: https://www.erranders.org/dashboard/orders/${order._id}`,
            ].filter(Boolean).join('\n'),
            { isPriority: true },
          );
        }
      } catch (e: any) {
        this.logger.warn(`Reconciliation WhatsApp failed for #${order.orderNumber}: ${e.message}`);
      }
    }

    this.logger.log(`Reconciliation submitted for order ${order.orderNumber}: estimated ₦${estimatedCost}, actual ₦${data.actualItemCost}, refund ₦${order.refundAmount}`);
    return order;
  }

  /**
   * Customer approves the reconciliation. If overpaid, refund the difference to their wallet.
   */
  async approveReconciliation(orderId: string, customerId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    const orderCustomerId = (order.customer?._id || order.customer)?.toString();
    if (orderCustomerId !== customerId.toString()) {
      throw new BadRequestException('Only the customer can approve reconciliation');
    }
    if (order.reconciliationStatus !== 'submitted') {
      throw new BadRequestException('No pending reconciliation to approve');
    }

    order.reconciliationStatus = 'approved';
    await order.save();

    // Tell the rider the money question is settled, so they can hand over with confidence.
    if (order.errander) {
      try {
        const riderDoc: any = await this.userModel.findById(order.errander).select('firstName whatsappNumber phone');
        const riderPhone = this.phoneOf(riderDoc);
        if (riderPhone) {
          await this.notificationsService.sendWhatsApp(
            riderPhone,
            [
              `Hi ${riderDoc?.firstName || 'there'}, Erranders Bot here 🤖`,
              '',
              `The customer approved your cost submission on order #${order.orderNumber}.`,
              order.refundAmount && order.refundAmount > 0
                ? `They are being refunded ₦${Number(order.refundAmount).toLocaleString()}.`
                : order.shortfallAmount && order.shortfallAmount > 0
                  ? `₦${Number(order.shortfallAmount).toLocaleString()} was charged to cover the difference.`
                  : 'No money is owed either way.',
              '',
              'Carry on with the delivery 🛵',
            ].join('\n'),
            { isPriority: true },
          );
        }
      } catch (e: any) {
        this.logger.warn(`Reconciliation approval WhatsApp to rider failed for #${order.orderNumber}: ${e.message}`);
      }
    }

    // If customer underpaid (over-budget), charge their wallet and UPDATE estimated cost so vendor transfer can succeed
    if (order.shortfallAmount && order.shortfallAmount > 0) {
      try {
        await this.walletsService.forceDebitWallet(
          customerId.toString(),
          order.shortfallAmount,
          `Deduction: Item cost reconciliation shortfall for order #${order.orderNumber}`
        );
        this.logger.log(`Debited shortfall ₦${order.shortfallAmount} from customer ${customerId} for order ${order.orderNumber}`);
        
        // Update the estimated cost so the maxAllowedDisbursement increases for the vendor payment
        if (!order.customDetails) order.customDetails = {} as any;
        order.customDetails.estimatedItemCost = order.actualItemCost;
        // Do not credit errander's wallet here because the platform will pay the vendor directly.
        await order.save();
      } catch (e) {
        this.logger.error(`Failed to process shortfall for order ${order.orderNumber}: ${e}`);
        throw new BadRequestException('Failed to process payment for the shortfall amount. Please check your wallet balance.');
      }
    }

    // If customer overpaid, refund the difference to their wallet
    if (order.refundAmount && order.refundAmount > 0) {
      try {
        // Unused buffer goes to bufferBalance, not balance.
        //
        // It belongs to the customer's bank and leaves on the nightly payout. Crediting `balance`
        // made it spendable in the app *and* payable to their bank — the same naira twice.
        await this.walletsService.creditBuffer(
          customerId.toString(),
          Number(order.refundAmount),
          `Unused safety buffer for order #${order.orderNumber}`,
        );
        this.logger.log(`Refunded ₦${order.refundAmount} to customer ${customerId} for order ${order.orderNumber}`);

        // Notify customer
        try {
          await this.notificationsService.sendNotification(customerId.toString(), {
            type: 'ORDER_UPDATE',
            title: 'Refund Credited',
            body: `₦${order.refundAmount.toLocaleString()} has been credited to your wallet for order #${order.orderNumber}.`,
            data: { orderId: order._id, orderNumber: order.orderNumber },
          });
          this.notificationsGateway.sendToUser(customerId.toString(), {
            title: 'Refund Credited',
            body: `₦${order.refundAmount.toLocaleString()} has been credited to your wallet for order #${order.orderNumber}.`,
            type: 'REFUND_CREDITED',
            data: {
              orderId: order._id,
              amount: order.refundAmount,
            }
          });
        } catch (e) {
          this.logger.warn(`Failed to notify customer about refund: ${e}`);
        }

        // WhatsApp Notification to Customer for Auto-Refund
        try {
          const custDoc = await this.userModel.findById(customerId).select('firstName phone');
          if (custDoc?.phone) {
            const refundMsg = [
              `Hi ${custDoc.firstName || 'there'}, Erranders Bot here 👋`,
              '',
              `Order #${order.orderNumber} is all settled. Your items came to ₦${(order.actualItemCost || 0).toLocaleString()}, so ₦${order.refundAmount.toLocaleString()} of change has gone back into your Erranders wallet.`,
              '',
              'Nothing else needed from you 💛',
              '— Erranders Bot',
            ].join('\n');
            this.notificationsService.sendWhatsApp(custDoc.phone, refundMsg).catch(err => {
              this.logger.warn(`Failed to dispatch WhatsApp refund alert for #${order.orderNumber}: ${err.message}`);
            });
          }
        } catch (e: any) {
          this.logger.warn(`Error dispatching refund WhatsApp for #${order.orderNumber}: ${e.message}`);
        }

        // Debit errander's wallet to retrieve unspent cash
        if (order.errander) {
          try {
            await this.walletsService.forceDebitWallet(
              order.errander.toString(),
              order.refundAmount,
              `Deduction: Unspent item cost buffer for order #${order.orderNumber}`,
            );
            this.logger.log(`Debited unspent buffer ₦${order.refundAmount} from errander ${order.errander.toString()} for order ${order.orderNumber}`);
          } catch (e) {
            this.logger.error(`Failed to debit unspent buffer from errander ${order.errander.toString()}: ${e}`);
          }
        }
      } catch (e) {
        this.logger.error(`Failed to credit refund for order ${order.orderNumber}: ${e}`);
        throw new BadRequestException('Refund failed. Please contact support.');
      }
    }

    return order;
  }
  private async getInterceptionPercentages(): Promise<{ firstPct: number; secondPct: number; enabled: boolean }> {
    try {
      const customSetting = await this.settingModel.findOne({ key: 'custom_errand' }).exec();
      const firstPct = Number(customSetting?.value?.interceptionFirstErranderPercentage ?? 60);
      const secondPct = Number(customSetting?.value?.interceptionSecondErranderPercentage ?? 40);
      const enabled = customSetting?.value?.interceptionEnabled !== false;
      return { firstPct, secondPct, enabled };
    } catch (e) {
      return { firstPct: 60, secondPct: 40, enabled: true };
    }
  }

  // --- INTERCEPTION ---

  async requestInterception(orderId: string, point: string, erranderId: string): Promise<Order> {
    const { enabled } = await this.getInterceptionPercentages();
    if (!enabled) {
      throw new BadRequestException('Order interception is currently disabled by system administration');
    }

    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.errander?.toString() !== erranderId) {
      throw new BadRequestException('You are not the errander for this order');
    }
    if (order.status !== OrderStatus.PICKED_UP && order.status !== OrderStatus.IN_TRANSIT) {
      throw new BadRequestException('Interception can only be requested after picking up the item');
    }

    order.status = OrderStatus.INTERCEPTION_PENDING;
    order.interception = {
      status: 'pending',
      point,
    };
    await order.save();

    // Broadcast to erranders that an interception is available
    await this.redisService.publish('notification:broadcast:erranders', JSON.stringify({
      type: 'INTERCEPTION_REQUESTED',
      data: { orderId: order._id, point },
    }));

    return order;
  }

  async acceptInterception(orderId: string, secondErranderId: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate('customer').populate('errander', 'firstName lastName user');
    if (!order) throw new NotFoundException('Order not found');
    if (order.status !== OrderStatus.INTERCEPTION_PENDING) {
      throw new BadRequestException('Order is not pending interception');
    }
    if (order.errander?.toString() === secondErranderId) {
      throw new BadRequestException('You cannot intercept your own order');
    }

    order.status = OrderStatus.INTERCEPTION_IN_PROGRESS;
    order.interception!.secondErrander = new Types.ObjectId(secondErranderId);
    order.interception!.status = 'accepted';
    await order.save();

    // Notify the student
    await this.notificationsService.sendNotification((order.customer as any)._id.toString(), {
      type: 'ORDER_INTERCEPTION_ACCEPTED',
      title: 'Package Hand-off',
      body: `Your package has been handed off at ${order.interception!.point} to a new errander who is on the way.`,
      data: { orderId: order._id },
    });

    // Notify the FIRST errander (directed) so their delivery page reloads
    const firstErranderUserId = (order.errander as any)?.user?.toString() || (order.errander as any)?._id?.toString() || order.errander?.toString();
    if (firstErranderUserId) {
      await this.redisService.publish(`notification:${firstErranderUserId}`, JSON.stringify({
        type: 'ORDER_INTERCEPTION_ACCEPTED',
        data: { orderId: order._id },
      }));
    }

    // Also broadcast to pool so all erranders can remove this order from pool
    await this.redisService.publish('notification:broadcast:erranders', JSON.stringify({
      type: 'INTERCEPTION_ACCEPTED',
      data: { orderId: order._id },
    }));

    // Return populated order
    return order.populate([
      { path: 'interception.secondErrander', select: 'firstName lastName phone avatar' },
      { path: 'customer', select: 'firstName lastName phone' },
    ]);
  }

  // --- ERRAND POOLING (CUSTOM ERRANDS) ---

  async recordOrderView(orderId: string, erranderId: string): Promise<any> {
    const order = await this.orderModel.findById(orderId).populate('viewers.errander', 'firstName lastName avatar phone rating');
    if (!order) throw new NotFoundException('Order not found');

    const hasViewed = order.viewers.some((v: any) => v.errander?._id?.toString() === erranderId.toString());

    if (!hasViewed) {
      const errander = await this.userModel.findById(erranderId);
      if (errander) {
        order.viewers.push({
          errander: errander._id,
          timestamp: new Date()
        });
        await order.save();

        const populatedOrder = await this.orderModel.findById(orderId).populate('viewers.errander', 'firstName lastName avatar phone rating').lean();

        // Notify customer via push notification
        const customerId = (order.customer as any)?._id?.toString() || order.customer?.toString();

        try {
          await this.notificationsService.sendNotification(customerId, {
            type: 'ORDER_UPDATE',
            title: 'Rider is viewing your request',
            body: `${errander.firstName} ${errander.lastName} is currently viewing your custom errand request!`,
            data: { orderId: order._id, orderNumber: order.orderNumber },
          });

          this.notificationsGateway.sendToUser(customerId, {
            title: 'Rider Viewing Request',
            body: `${errander.firstName} ${errander.lastName} is currently viewing your custom errand request!`,
            type: 'ERRAND_VIEWER_ADDED',
            data: {
              orderId: order._id,
              viewers: populatedOrder?.viewers || []
            }
          });
        } catch (e) {
          this.logger.warn(`Failed to notify customer about order view: ${e}`);
        }

        return populatedOrder;
      }
    }

    return order;
  }

  async createErrandPool(orderId: string, customerId: string, title: string, maxParticipants = 4): Promise<any> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    const orderCustomerId = (order.customer as any)?._id?.toString() || order.customer?.toString();
    if (orderCustomerId !== customerId.toString()) throw new BadRequestException('Not authorized');

    if (order.type !== 'custom_errand') throw new BadRequestException('Only custom errands can be pooled');
    if (order.isPooledErrand) throw new BadRequestException('Order is already in a pool');
    if (order.paymentStatus !== PaymentStatus.PAID) throw new BadRequestException('Order must be paid before creating a pool');
    if ((order as any).paymentMethod === 'cash') throw new BadRequestException('Cash orders cannot be pooled');

    const poolCode = 'POOL-' + Math.random().toString(36).substring(2, 8).toUpperCase();

    const pool = await this.errandPoolModel.create({
      poolCode,
      title,
      creator: customerId,
      orders: [order._id],
      baseDeliveryFee: order.deliveryFee,
      maxParticipants,
      expiresAt: new Date(Date.now() + 60 * 60 * 1000) // 1 hour expiry
    });

    order.isPooledErrand = true;
    order.errandPoolId = pool._id;
    await order.save();

    return pool;
  }

  async getOpenPools(req?: any): Promise<any[]> {
    const filter: any = { status: 'open' };

    // Campus tenancy: an errand pool inherits its campus from the orders it
    // groups. Pre-filter on the (indexed) order institution, then drop any
    // cross-campus orders that slipped into a pool.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      const poolIds = await this.orderModel.distinct('errandPoolId', {
        institution,
        errandPoolId: { $ne: null },
      });
      filter._id = { $in: poolIds };
    }

    const pools = await this.errandPoolModel.find(filter)
      .populate('creator', 'firstName lastName avatar')
      .populate('orders')
      .sort({ createdAt: -1 })
      .lean();

    if (!institution) return pools;

    // Final guard: never hand a rider an order from another campus.
    return pools
      .map((pool: any) => ({
        ...pool,
        orders: (pool.orders || []).filter(
          (order: any) => String(order?.institution) === String(institution),
        ),
      }))
      .filter((pool: any) => pool.orders.length > 0);
  }

  async joinPool(poolId: string, orderId: string, customerId: string): Promise<any> {
    let pool = await this.errandPoolModel.findById(poolId);
    if (!pool) throw new NotFoundException('Pool not found');
    if (pool.status !== 'open') throw new BadRequestException('Pool is no longer open');
    if (pool.orders.length >= pool.maxParticipants) throw new BadRequestException('Pool is full');

    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.customer.toString() !== customerId) throw new BadRequestException('Not authorized');
    if (order.type !== 'custom_errand') throw new BadRequestException('Only custom errands can be pooled');
    if (order.isPooledErrand) throw new BadRequestException('Order is already in a pool');
    if (order.paymentStatus !== PaymentStatus.PAID) throw new BadRequestException('Order must be paid before joining a pool');
    if ((order as any).paymentMethod === 'cash') throw new BadRequestException('Cash orders cannot be pooled');

    // Add to pool atomically to prevent race conditions exceeding maxParticipants
    pool = await this.errandPoolModel.findOneAndUpdate(
      {
        _id: poolId,
        status: 'open',
        $expr: { $lt: [{ $size: "$orders" }, "$maxParticipants"] }
      },
      {
        $addToSet: { orders: order._id }
      },
      { new: true }
    );

    if (!pool) {
      throw new BadRequestException('Failed to join pool: pool may be full or closed');
    }

    order.isPooledErrand = true;
    order.errandPoolId = pool._id;

    // Calculate split fee
    const currentParticipantCount = pool.orders.length;
    const splitFee = Math.floor(pool.baseDeliveryFee / currentParticipantCount);

    order.deliveryFee = splitFee;
    await order.save();

    // Issue refunds to previous participants for the difference
    for (const memberOrderId of pool.orders) {
      if (memberOrderId.toString() === order._id.toString()) continue; // Skip new member

      const memberOrder = await this.orderModel.findById(memberOrderId);
      if (memberOrder && memberOrder.deliveryFee > splitFee) {
        const refundDiff = memberOrder.deliveryFee - splitFee;
        memberOrder.deliveryFee = splitFee;
        await memberOrder.save();

        try {
          await this.walletsService.creditWallet(
            memberOrder.customer.toString(),
            refundDiff,
            `Delivery Fee Refund: Shared Pool (${pool.title}) adjusted fee`,
            memberOrder._id.toString()
          );
        } catch (e) {
          this.logger.error(`Failed to refund pool discount for order ${memberOrder.orderNumber}: ${e}`);
        }
      }
    }

    if (pool.orders.length >= pool.maxParticipants) {
      pool.status = 'locked'; // Auto lock if full
      await pool.save();
    }

    return pool;
  }

  async lockPool(poolId: string, customerId: string): Promise<any> {
    const pool = await this.errandPoolModel.findById(poolId);
    if (!pool) throw new NotFoundException('Pool not found');
    if (pool.creator.toString() !== customerId) throw new BadRequestException('Only the creator can lock the pool');
    if (pool.status !== 'open') throw new BadRequestException('Pool is already locked or completed');

    pool.status = 'locked';
    await pool.save();

    return pool;
  }

  async updateOrderDeliveryDate(orderId: string, newDate: Date) {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    order.scheduledTime = newDate;
    order.status = OrderStatus.CONFIRMED;
    await order.save();

    if (order.paymentStatus === PaymentStatus.PAID) {
      await this.broadcastNewOrderToErranders(order);
    }
  }

  async updateIssues(orderId: string, issues: string): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) {
      throw new NotFoundException('Order not found');
    }
    order.issues = issues;
    return (order as any).save();
  }

  async disburseToVendor(
    orderId: string,
    erranderId: string,
    vendorBankDetails: { accountNumber: string; bankCode: string; bankName: string; accountName: string },
    amount: number,
    itemsPhoto?: string,
  ): Promise<Order> {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');

    // Validation: must be a custom errand
    if (order.type !== OrderType.CUSTOM_ERRAND) {
      throw new BadRequestException('Only custom errands support vendor disbursement');
    }

    // Fallback mode: the customer pays the vendor, not Erranders.
    //
    // When the Paystack balance cannot cover a custom errand, the platform cannot front the
    // goods. In that mode the rider still captures the vendor's account at the counter, but
    // the transfer is made by the customer and the rider's job is to confirm the vendor was
    // paid before handing anything over. Erranders keeps only its fee, so it needs almost no
    // float.
    const paymentSettings = await this.settingModel.findOne({ key: 'custom_errand' }).lean().exec();
    const customErrandPaymentMode = (paymentSettings as any)?.value?.customErrandPaymentMode || 'platform_pays_vendor';

    if (customErrandPaymentMode === 'customer_pays_vendor') {
      const resolvedName = vendorBankDetails?.accountName || '';
      (order as any).vendorPaymentMode = 'customer_pays_vendor';
      (order as any).pendingVendorPayment = {
        accountNumber: vendorBankDetails?.accountNumber,
        bankCode: vendorBankDetails?.bankCode,
        bankName: vendorBankDetails?.bankName,
        accountName: resolvedName,
        amount: Number(amount) || 0,
        requestedAt: new Date(),
        requestedBy: erranderId,
      };
      await order.save();

      // Tell the customer exactly who to pay, so the rider is not stranded at the counter.
      const customerId = (order.customer as any)?._id?.toString() || order.customer?.toString();
      if (customerId) {
        await this.notificationsService
          .sendNotification(customerId, {
            title: 'Pay the vendor to continue',
            body: `Transfer ₦${(Number(amount) || 0).toLocaleString()} to ${resolvedName || 'the vendor'} (${vendorBankDetails?.bankName || ''} ${vendorBankDetails?.accountNumber || ''}) for order #${order.orderNumber}. Your rider is waiting at the counter.`,
            type: 'VENDOR_PAYMENT_REQUEST',
            data: { orderId: order._id.toString() },
          })
          .catch(() => {});
      }

      return order;
    }

    // Validation: must be the assigned errander
    const orderErranderId = (order.errander as any)?._id ? (order.errander as any)._id.toString() : order.errander?.toString();
    if (!orderErranderId || orderErranderId !== erranderId.toString()) {
      throw new BadRequestException('You are not assigned to this order');
    }

    // Validation: must be paid
    if (order.paymentStatus !== PaymentStatus.PAID) {
      throw new BadRequestException('Order has not been paid yet');
    }

    // Validation: must not already be disbursed
    if (order.itemCostDisbursementStatus === 'transferred') {
      throw new BadRequestException('Vendor has already been paid for this order');
    }

    // Validation: order must be in active state (confirmed or ready_for_pickup or picked_up)
    const validStatuses = [OrderStatus.CONFIRMED, OrderStatus.READY_FOR_PICKUP, OrderStatus.PICKED_UP];
    if (!validStatuses.includes(order.status as OrderStatus)) {
      throw new BadRequestException(`Cannot process vendor payment in status: ${order.status}`);
    }

    // FRAUD PREVENTION: Block self-transfers — errander cannot send money to their own bank
    const erranderWallet = await this.walletsService.getOrCreateWallet(erranderId);
    if (erranderWallet.bankDetails?.accountNumber && erranderWallet.bankDetails?.bankCode) {
      if (
        erranderWallet.bankDetails.accountNumber === vendorBankDetails.accountNumber &&
        erranderWallet.bankDetails.bankCode === vendorBankDetails.bankCode
      ) {
        throw new BadRequestException('You cannot transfer to your own bank account. Please enter the vendor\'s bank details.');
      }
    }

    const itemCost = order.customDetails?.estimatedItemCost || 0;
    const itemCostBuffer = order.customDetails?.itemCostBuffer || 0;
    const expectedWithBuffer = itemCost + itemCostBuffer + (order.deliveryFee || 0) + (order.serviceFee || 0);
    const bufferPaid = Math.abs((order.total || 0) - expectedWithBuffer) < 1;
    const maxAllowedDisbursement = itemCost + (bufferPaid ? itemCostBuffer : 0);
    
    if (maxAllowedDisbursement <= 0) {
      throw new BadRequestException('No item cost to disburse');
    }
    
    // The typed account name is a claim; Paystack knows the truth.
    //
    // Without this, the self-transfer check above only catches a rider entering their own
    // saved account exactly. A friend's account, or their own at another bank, passes that
    // check — and the platform wires the business's money to it. Resolving the account
    // forces the name to come from Paystack, so a rider cannot substitute an account.
    let resolvedAccountName = '';
    try {
      const resolved: any = await this.paystackService.resolveAccount(
        vendorBankDetails.accountNumber,
        vendorBankDetails.bankCode,
      );
      resolvedAccountName = String(resolved?.account_name || '').trim();
    } catch {
      throw new BadRequestException(
        'Could not verify that account. Check the account number and bank.',
      );
    }

    if (!resolvedAccountName) {
      throw new BadRequestException(
        'Could not verify that account. Check the account number and bank.',
      );
    }

    const typedName = String(vendorBankDetails.accountName || '').trim();
    if (typedName && typedName.toLowerCase() !== resolvedAccountName.toLowerCase()) {
      throw new BadRequestException(
        `That account name does not match the account number. The account belongs to ${resolvedAccountName}.`,
      );
    }

    // A rider's own name on the receiving account is the same fraud by another route.
    const erranderUser = await this.userModel.findById(orderErranderId).select('firstName lastName').lean().exec();
    if (erranderUser) {
      const erranderName = `${(erranderUser as any).firstName || ''} ${(erranderUser as any).lastName || ''}`
        .trim()
        .toLowerCase();
      if (erranderName && resolvedAccountName.toLowerCase() === erranderName) {
        throw new BadRequestException(
          'This account belongs to the rider, not to the vendor.',
        );
      }
    }

    const transferAmount = Number(amount);
    
    if (!transferAmount || isNaN(transferAmount) || transferAmount <= 0) {
      throw new BadRequestException('Invalid transfer amount');
    }
    
    if (transferAmount > maxAllowedDisbursement) {
      throw new BadRequestException(`Cannot transfer more than the customer's item budget (₦${maxAllowedDisbursement.toLocaleString()}). Please request customer price approval if the items cost more.`);
    }

    const transferRef = `VENDOR-${order.orderNumber}-${uuidv4().slice(0, 6).toUpperCase()}`;

    // Store items photo and actual item cost
    if (itemsPhoto && typeof itemsPhoto === 'string') {
      order.itemsPhoto = itemsPhoto;
    }
    order.actualItemCost = transferAmount; // Automatically reconcile since the errander transferred exactly this amount

    const isTestKey = process.env.PAYSTACK_SECRET_KEY?.startsWith('sk_test');
    const useMock = Boolean(isTestKey || process.env.USE_MOCK_PAYOUT === 'true');

    try {
      const recipient = await this.paystackService.createTransferRecipient({
        name: resolvedAccountName || vendorBankDetails.accountName,
        account_number: vendorBankDetails.accountNumber,
        bank_code: vendorBankDetails.bankCode,
      });

      const transfer = await this.paystackService.initiateTransfer({
        amount: transferAmount,
        reference: transferRef,
        recipient: recipient.recipient_code,
        reason: `Vendor payment for errand ${order.orderNumber}`,
      });

      if ((transfer as any).status === true || (transfer as any).status === 'success') {
        order.itemCostDisbursementStatus = 'transferred';
        order.itemCostTransferReference = transferRef;
        order.vendorPaymentDetails = {
          bankName: vendorBankDetails.bankName,
          bankCode: vendorBankDetails.bankCode,
          accountNumber: vendorBankDetails.accountNumber,
          accountName: vendorBankDetails.accountName,
          transferReference: transferRef,
          transferredAt: new Date(),
        };
        await (order as any).save();
        this.logger.log(`Vendor paid ₦${transferAmount} for order ${order.orderNumber} → ${vendorBankDetails.accountName} (${vendorBankDetails.bankName})`);
      } else {
        throw new Error((transfer as any).message || 'Transfer failed');
      }
    } catch (transferError: any) {
      this.logger.error(`Vendor transfer failed for order ${order.orderNumber}: ${transferError.message}`);

      if (useMock) {
        order.itemCostDisbursementStatus = 'transferred';
        order.itemCostTransferReference = `MOCK-${transferRef}`;
        order.vendorPaymentDetails = {
          bankName: vendorBankDetails.bankName,
          bankCode: vendorBankDetails.bankCode,
          accountNumber: vendorBankDetails.accountNumber,
          accountName: vendorBankDetails.accountName,
          transferReference: `MOCK-${transferRef}`,
          transferredAt: new Date(),
        };
        await (order as any).save();
        this.logger.log(`[MOCK] Vendor paid ₦${transferAmount} mock-transferred for order ${order.orderNumber}`);
      } else {
        order.itemCostDisbursementStatus = 'failed';
        await (order as any).save();
        throw new BadRequestException(`Vendor transfer failed: ${transferError.message}. Please try again or contact support.`);
      }
    }

    // Notify the customer that the vendor has been paid
    try {
      await this.notificationsService.sendNotification(order.customer.toString(), {
        title: 'Vendor Paid! 🛒',
        body: `Your errander has paid ₦${transferAmount.toLocaleString()} to ${vendorBankDetails.accountName} (${vendorBankDetails.bankName}) for your items.`,
        type: 'VENDOR_PAID',
        data: { orderId: order._id.toString() },
      });
    } catch (e) {
      this.logger.error(`Failed to notify customer about vendor payment: ${e}`);
    }

    return order;
  }

  
  async markItemUnavailable(orderId: string, itemId: string, userId: string) {
    const order = await this.orderModel.findById(orderId).populate('vendor');
    if (!order) throw new NotFoundException('Order not found');
    
    const isVendorOwner = order.vendor && (order.vendor as any).owner?.toString() === userId;

    if (order.errander?.toString() !== userId && order.customer?.toString() !== userId && !isVendorOwner) {
      throw new BadRequestException('Unauthorized');
    }

    let itemFound = false;
    let refundedAmount = 0;
    const jsonOrder = order.toJSON();

    // Helper: match by _id or ref
    const matchItem = (item: any) => {
      if (!item) return false;
      return item._id?.toString() === itemId || item.menuItem?.toString() === itemId || item.product?.toString() === itemId;
    };
    
    // Check menuItems
    if (!itemFound && jsonOrder.menuItems) {
      const idx = jsonOrder.menuItems.findIndex((i: any) => matchItem(i));
      if (idx !== -1) {
        const jsonItem = jsonOrder.menuItems[idx];
        const docItem = order.menuItems[idx] as any;
        if (docItem.status === 'unavailable') throw new BadRequestException('Item already marked unavailable');
        docItem.status = 'unavailable';
        itemFound = true;
        refundedAmount = jsonItem.subtotal;
        await this.menuItemModel.findByIdAndUpdate(jsonItem.menuItem, { isAvailable: false }).catch(() => {});
      }
    }
    
    // Check items
    if (!itemFound && jsonOrder.items) {
      const idx = jsonOrder.items.findIndex((i: any) => matchItem(i));
      if (idx !== -1) {
        const jsonItem = jsonOrder.items[idx];
        const docItem = order.items[idx] as any;
        if (docItem.status === 'unavailable') throw new BadRequestException('Item already marked unavailable');
        docItem.status = 'unavailable';
        itemFound = true;
        refundedAmount = jsonItem.subtotal;
        await this.productModel.findByIdAndUpdate(jsonItem.product, { isAvailable: false }).catch(() => {});
      }
    }

    // Check packs
    if (!itemFound && jsonOrder.packs) {
      for (let pIdx = 0; pIdx < jsonOrder.packs.length; pIdx++) {
        const pack = jsonOrder.packs[pIdx];
        if (!pack.items) continue;
        const idx = pack.items.findIndex((i: any) => matchItem(i));
        if (idx !== -1) {
          const jsonItem = pack.items[idx];
          const docItem = (order.packs as any)[pIdx].items[idx] as any;
          if (docItem.status === 'unavailable') throw new BadRequestException('Item already marked unavailable');
          docItem.status = 'unavailable';
          itemFound = true;
          refundedAmount = jsonItem.subtotal;
          await this.productModel.findByIdAndUpdate(jsonItem.product, { isAvailable: false }).catch(() => {});
          break;
        }
      }
    }
    
    if (!itemFound) throw new NotFoundException('Item not found in order');

    // Never let a refund push the order below zero.
    //
    // `-=` was unbounded: an item refunded twice, or a refund against an already-reduced order,
    // produced ERR-911866DD with a subtotal of -2,400 and a total to match. Clamping keeps the
    // ledger readable and makes a second refund show up as a zero instead of a negative price.
    const refundable = Math.max(0, Math.min(refundedAmount, Number(order.subtotal) || 0));
    if (refundable < refundedAmount) {
      this.logger.warn(
        `Refund capped for ${order.orderNumber}: requested ₦${refundedAmount}, applied ₦${refundable} ` +
        `(subtotal ₦${order.subtotal})`,
      );
    }
    refundedAmount = refundable;
    order.subtotal = Math.max(0, (Number(order.subtotal) || 0) - refundedAmount);
    order.total = Math.max(0, (Number(order.total) || 0) - refundedAmount);

    // Record it on the order so the screen can explain the arithmetic instead of appearing wrong.
    (order as any).refundedItemsTotal =
      (Number((order as any).refundedItemsTotal) || 0) + refundedAmount;
    
    if (refundedAmount > 0) {
      // 1. Debit the vendor if they've already been paid
      if (order.paymentStatus === 'paid' && order.vendor) {
        const fullOrder = await this.orderModel.findById(orderId).populate('vendor');
        if (fullOrder && fullOrder.vendor) {
          const ownerId = (fullOrder.vendor as any).owner;
          if (ownerId) {
            const markupPct = fullOrder.foodMarkupPercentage || 5;
            const vendorRefundShare = Math.round(refundedAmount / (1 + (markupPct / 100)));
            
            // Debit the vendor's wallet
            await this.walletsService.debitWallet(
              ownerId.toString(),
              vendorRefundShare,
              `Reversal for unavailable item in Order #${order.orderNumber}`
            ).catch(e => this.logger.error(`Failed to debit vendor ${ownerId} for ${vendorRefundShare}`, e));
            
            // Deduct from order vendor share
            order.vendorShare = Math.max(0, (order.vendorShare || 0) - vendorRefundShare);
            
            // Deduct from platform share
            order.platformShare = Math.max(0, (order.platformShare || 0) - (refundedAmount - vendorRefundShare));
          }
        }
      }

      // 2. Refund the student
      const customer = await this.userModel.findById(order.customer);
      if (customer) {
        await this.walletsService.creditWallet(
          customer._id.toString(),
          refundedAmount,
          `Refund for unavailable item in Order #${order.orderNumber}`,
          order._id.toString(),
          `refund_item_${itemId}_${Date.now()}`
        );
        
        this.notificationsService.sendNotification(customer._id.toString(), {
          title: 'Item Refunded 💸',
          body: `An item was out of stock. ₦${refundedAmount} has been instantly refunded to your Erranders Wallet!`,
          type: 'order_refund',
          data: { orderId: order._id.toString() }
        }).catch(() => {});
      }
    }

    await order.save();
    
    const otherParty = order.errander?.toString() === userId ? order.customer?.toString() : order.errander?.toString();
    if (otherParty) {
      this.notificationsGateway.sendToUser(otherParty, {
        type: 'ORDER_UPDATED',
        title: 'Order Updated',
        body: 'An item was marked unavailable.',
        data: { orderId: order._id }
      });
    }

    return order;
  }

  async requestItemSubstitute(orderId: string, itemId: string, substituteItemId: string, userId: string, itemName?: string, substituteItemIds?: string[]) {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.errander?.toString() !== userId) throw new BadRequestException('Only errander can suggest substitute');

    let originalItemName = '';
    
    // Normalize to an array of IDs
    const idsToFetch = substituteItemIds?.length ? substituteItemIds : (substituteItemId ? [substituteItemId] : []);
    if (idsToFetch.length === 0) throw new BadRequestException('At least one substitute item must be provided');

    const substituteOptions: any[] = [];
    
    for (const sId of idsToFetch) {
      const substituteMenu = await this.menuItemModel.findById(sId);
      const substituteProd = await this.productModel.findById(sId);
      const substituteObj = substituteMenu || substituteProd;
      
      if (!substituteObj) throw new NotFoundException(`Substitute item ${sId} not found in store`);
      const subVendorId = (substituteObj as any).vendorId || (substituteObj as any).vendor;
      if (subVendorId?.toString() !== order.vendor?.toString()) {
        throw new BadRequestException('Substitute must be from the same vendor');
      }
      substituteOptions.push({
        _id: substituteObj._id.toString(),
        name: substituteObj.name,
        price: (substituteObj as any).price || (substituteObj as any).pricePerPortion,
        image: substituteObj.image
      });
    }
    // Let's keep a primary name for the push notification title
    const primarySubstituteName = substituteOptions[0].name;

    let itemFound = false;
    
    // Convert to plain JSON to guarantee all _id fields are accessible
    const jsonOrder = order.toJSON();
    
    // Log everything for debugging
    console.log(`[SUBSTITUTE] Looking for itemId=${itemId} itemName=${itemName} in order ${orderId}`);
    console.log(`[SUBSTITUTE] menuItems: ${JSON.stringify(jsonOrder.menuItems?.map((i: any) => ({ _id: i._id, menuItem: i.menuItem, name: i.name })))}`);
    console.log(`[SUBSTITUTE] items: ${JSON.stringify(jsonOrder.items?.map((i: any) => ({ _id: i._id, product: i.product, name: i.name })))}`);
    console.log(`[SUBSTITUTE] packs: ${JSON.stringify(jsonOrder.packs?.map((p: any) => ({ name: p.name, items: p.items?.map((i: any) => ({ _id: i._id, product: i.product, name: i.name })) })))}`);

    // Helper: check if an item matches by _id, ref, or name
    const matches = (item: any) => {
      if (!item) return false;
      const id1 = item._id?.toString();
      const id2 = item.menuItem?.toString();
      const id3 = item.product?.toString();
      if (id1 === itemId || id2 === itemId || id3 === itemId) return true;
      // Name-based fallback if itemName was provided
      if (itemName && item.name?.toLowerCase() === itemName.toLowerCase()) return true;
      return false;
    };

    // Search menuItems
    if (!itemFound && jsonOrder.menuItems) {
      const idx = jsonOrder.menuItems.findIndex((i: any) => matches(i));
      if (idx !== -1) {
        const found = jsonOrder.menuItems[idx];
        originalItemName = found.name;
        const menuItems = [...order.menuItems];
        (menuItems[idx] as any).status = 'pending_substitute';
        (menuItems[idx] as any).substituteOptions = substituteOptions;
        order.set('menuItems', menuItems);
        itemFound = true;
      }
    }
    
    // Search items
    if (!itemFound && jsonOrder.items) {
      const idx = jsonOrder.items.findIndex((i: any) => matches(i));
      if (idx !== -1) {
        const found = jsonOrder.items[idx];
        originalItemName = found.name;
        const items = [...order.items];
        (items[idx] as any).status = 'pending_substitute';
        (items[idx] as any).substituteOptions = substituteOptions;
        order.set('items', items);
        itemFound = true;
      }
    }

    // Search packs
    // ALWAYS search packs even if itemFound because items can be duplicated across order.items and order.packs
    if (jsonOrder.packs) {
      const packs = [...order.packs];
      for (let pIdx = 0; pIdx < jsonOrder.packs.length; pIdx++) {
        const pack = packs[pIdx];
        if (!pack.items) continue;
        const idx = pack.items.findIndex((i: any) => matches(i));
        if (idx !== -1) {
          const found = pack.items[idx];
          originalItemName = found.name;
          pack.items = [...pack.items];
          pack.items[idx].status = 'pending_substitute';
          pack.items[idx].substituteOptions = substituteOptions;
          itemFound = true;
        }
      }
      order.set('packs', packs);
    }

    if (!itemFound) {
      console.error(`[SUBSTITUTE FAILED] Could not find item. itemId=${itemId} itemName=${itemName}`);
      throw new NotFoundException('Original item not found in order');
    }

    order.markModified('menuItems');
    order.markModified('items');
    order.markModified('packs');
    await order.save();

    const multiOptionText = substituteOptions.length > 1 ? `or ${substituteOptions.length - 1} other options ` : '';

    this.notificationsService.sendNotification(order.customer.toString(), {
      title: 'Substitute Suggested 🔄',
      body: `${originalItemName} is out of stock. Your Errander suggested ${primarySubstituteName} ${multiOptionText}instead. Please review!`,
      type: 'substitute_request',
      data: { orderId: order._id.toString(), itemId, substituteItemId: idsToFetch[0] }
    }).catch(() => {});
    
    this.notificationsGateway.sendToUser(order.customer.toString(), {
      type: 'SUBSTITUTE_REQUEST',
      title: 'Review Substitute',
      body: `${originalItemName} is unavailable. Accept ${primarySubstituteName} ${multiOptionText}instead?`,
      data: { orderId: order._id, itemId, substituteItemId: idsToFetch[0], substituteItemIds: idsToFetch, substituteOptions, originalItemName, substituteName: primarySubstituteName }
    });

    return { success: true, message: 'Substitute request sent to student' };
  }


  /**
   * A substitute is judged on the total, never on the portion count.
   *
   * Two portions of gizzard at 300 each is a 600 line. One portion of fish at 600 is also a
   * 600 line, so it is a fair swap — but comparing unit prices calls the fish "twice as
   * expensive", and comparing nothing but multiplying the fish's unit price by the
   * gizzard's quantity bills 1,200. Both are wrong for the same reason: the thing being
   * replaced is the money, not the number of portions.
   */
  private assertSubstituteTotalNotHigher(
    originalTotal: number,
    substituteTotal: number,
    substituteName: string,
  ): void {
    if (substituteTotal > originalTotal) {
      throw new BadRequestException(
        `${substituteName} costs ₦${substituteTotal} but the item being replaced is ₦${originalTotal}. A substitute must not cost more than the original.`,
      );
    }
  }

  /** A replacement replaces the whole line, so it is one portion unless stated otherwise. */
  private substituteQuantity(requested?: any): number {
    const qty = Number(requested);
    return Number.isFinite(qty) && qty > 0 ? Math.floor(qty) : 1;
  }

  async resolveItemSubstitute(orderId: string, itemId: string, accept: boolean, substituteItemId: string, userId: string, itemName?: string, note?: string) {
    const order = await this.orderModel.findById(orderId);
    if (!order) throw new NotFoundException('Order not found');
    if (order.customer?.toString() !== userId) throw new BadRequestException('Only student can resolve substitute');

    if (!accept) {
      return this.markItemUnavailable(orderId, itemId, userId);
    }

    if (!substituteItemId) throw new BadRequestException('Substitute item id is required');

    const substituteMenu = await this.menuItemModel.findById(substituteItemId);
    const substituteProd = await this.productModel.findById(substituteItemId);
    const substituteObj = substituteMenu || substituteProd;
    
    if (!substituteObj) throw new NotFoundException('Substitute item not found');

    let itemFound = false;
    let originalItemPrice = 0;
    let quantity = 1;
    const jsonOrder = order.toJSON();
    
    const matches = (item: any) => {
      if (!item) return false;
      const id1 = item._id?.toString();
      const id2 = item.menuItem?.toString();
      const id3 = item.product?.toString();
      if (id1 === itemId || id2 === itemId || id3 === itemId) return true;
      if (itemName && item.name?.toLowerCase() === itemName.toLowerCase()) return true;
      return false;
    };
    
    if (jsonOrder.menuItems) {
      const idx = jsonOrder.menuItems.findIndex((i: any) => matches(i));
      if (idx !== -1) {
        const jsonItem = jsonOrder.menuItems[idx];
        const menuItems = [...order.menuItems];
        const docItem = menuItems[idx] as any;
        if (docItem.status === 'unavailable' || docItem.status === 'substituted') {
          throw new BadRequestException('Item already handled');
        }
        originalItemPrice = jsonItem.price || 0;
        quantity = jsonItem.quantity || 1;

        const substitutePrice = Number((substituteObj as any).price || (substituteObj as any).pricePerPortion || 0);
        const substituteQty = this.substituteQuantity(undefined);
        const originalTotal = originalItemPrice * quantity;
        const substituteTotal = substitutePrice * substituteQty;
        this.assertSubstituteTotalNotHigher(originalTotal, substituteTotal, substituteObj.name);

        docItem.status = 'substituted';
        docItem.substitutedWith = { menuItem: substituteObj._id, name: substituteObj.name, originalName: jsonItem.name, note: note || '' };
        docItem.name = substituteObj.name;
        docItem.price = substitutePrice;
        // Charge for what they actually get: one portion, not the gizzard's count.
        docItem.quantity = substituteQty;
        docItem.subtotal = substituteTotal;
        
        order.set('menuItems', menuItems);
        itemFound = true;
      }
    }

    if (jsonOrder.items) {
      const idx = jsonOrder.items.findIndex((i: any) => matches(i));
      if (idx !== -1) {
        const jsonItem = jsonOrder.items[idx];
        const items = [...order.items];
        const docItem = items[idx] as any;
        if (docItem.status === 'unavailable' || docItem.status === 'substituted') {
          throw new BadRequestException('Item already handled');
        }
        originalItemPrice = jsonItem.price || 0;
        quantity = jsonItem.quantity || 1;

        const substitutePrice = Number((substituteObj as any).price || (substituteObj as any).pricePerPortion || 0);
        const substituteQty = this.substituteQuantity(undefined);
        const substituteTotal = substitutePrice * substituteQty;
        this.assertSubstituteTotalNotHigher(originalItemPrice * quantity, substituteTotal, substituteObj.name);

        docItem.status = 'substituted';
        docItem.substitutedWith = { product: substituteObj._id, name: substituteObj.name, originalName: jsonItem.name, note: note || '' };
        docItem.name = substituteObj.name;
        docItem.price = substitutePrice;
        docItem.quantity = substituteQty;
        docItem.subtotal = substituteTotal;
        
        order.set('items', items);
        itemFound = true;
      }
    }

    if (jsonOrder.packs) {
      const packs = [...order.packs];
      for (let pIdx = 0; pIdx < jsonOrder.packs.length; pIdx++) {
        const pack = jsonOrder.packs[pIdx];
        if (!pack.items) continue;
        const idx = pack.items.findIndex((i: any) => matches(i));
        if (idx !== -1) {
          const jsonItem = pack.items[idx];
          packs[pIdx].items = [...packs[pIdx].items];
          const docItem = packs[pIdx].items[idx] as any;
          
          if (docItem.status === 'unavailable' || docItem.status === 'substituted') {
            throw new BadRequestException('Item already handled');
          }
          originalItemPrice = jsonItem.price || 0;
          quantity = jsonItem.quantity || 1;

          const substitutePrice = Number((substituteObj as any).price || (substituteObj as any).pricePerPortion || 0);
          const substituteQty = this.substituteQuantity(undefined);
          const substituteTotal = substitutePrice * substituteQty;
          this.assertSubstituteTotalNotHigher(originalItemPrice * quantity, substituteTotal, substituteObj.name);

          docItem.status = 'substituted';
          docItem.substitutedWith = { product: substituteObj._id, name: substituteObj.name, originalName: jsonItem.name, note: note || '' };
          docItem.name = substituteObj.name;
          docItem.price = substitutePrice;
          docItem.quantity = substituteQty;
          docItem.subtotal = substituteTotal;
          
          // Re-calculate pack subtotal
          const packItems = packs[pIdx].items;
          const newPackSubtotal = packItems.reduce((acc: any, curr: any) => acc + (curr.subtotal || 0), 0);
          (packs[pIdx] as any).subtotal = newPackSubtotal;
          
          itemFound = true;
          break; // Stop searching this pack, but keep going for other packs
        }
      }
      order.set('packs', packs);
    }

    if (!itemFound) throw new NotFoundException('Original item not found in order');

    const originalSubtotal = originalItemPrice * quantity;
    const newSubtotal = ((substituteObj as any).price || (substituteObj as any).pricePerPortion) * quantity;
    const priceDiff = newSubtotal - originalSubtotal;

    // Handle Financial Implications
    if (priceDiff > 0) {
      // Must charge extra
      const wallet = await this.walletsService.getWallet(order.customer.toString());
      if (!wallet || wallet.balance < priceDiff) {
        throw new HttpException('PaymentRequired: Insufficient wallet balance to cover the substitute difference.', 402);
      }
      // Debit student
      await this.walletsService.debitWallet(
        order.customer.toString(),
        priceDiff,
        `Extra charge for substitute item: ${substituteObj.name}`
      );
    } else if (priceDiff < 0) {
      // Refund difference
      const refundAmount = Math.abs(priceDiff);
      await this.walletsService.creditWallet(
        order.customer.toString(),
        refundAmount,
        `Refund for cheaper substitute item: ${substituteObj.name}`,
        order._id.toString(),
        `refund_sub_${itemId}_${Date.now()}`
      );
    }

    // Update order totals
    if (priceDiff !== 0) {
      order.subtotal += priceDiff;
      order.total += priceDiff;
      
      // Update vendor share if already paid
      if (order.vendor) {
        const fullOrder = await this.orderModel.findById(orderId).populate('vendor');
        if (fullOrder && fullOrder.vendor) {
          const ownerId = (fullOrder.vendor as any).owner;
          if (ownerId) {
            const markupPct = fullOrder.foodMarkupPercentage || 5;
            const vendorDiffShare = Math.round(priceDiff / (1 + (markupPct / 100)));
            order.vendorShare = Math.max(0, (order.vendorShare || 0) + vendorDiffShare);
            order.platformShare = Math.max(0, (order.platformShare || 0) + (priceDiff - vendorDiffShare));
            
            if (order.paymentStatus === 'paid') {
              if (priceDiff > 0) {
                // Credit vendor the extra
                await this.walletsService.creditWallet(
                  ownerId.toString(),
                  vendorDiffShare,
                  `Additional payment for substitute in Order #${order.orderNumber}`,
                  order._id.toString(),
                  `credit_sub_${itemId}_${Date.now()}`
                ).catch(() => {});
              } else {
                // Debit vendor the refund
                await this.walletsService.debitWallet(
                  ownerId.toString(),
                  Math.abs(vendorDiffShare),
                  `Reversal for cheaper substitute in Order #${order.orderNumber}`
                ).catch(() => {});
              }
            }
          }
        }
      }
    }

    await order.save();

    if (order.errander) {
      this.notificationsService.sendNotification(order.errander.toString(), {
        title: 'Substitute Accepted ✅',
        body: `The student accepted the substitute: ${substituteObj.name}`,
        type: 'substitute_accepted',
        data: { orderId: order._id.toString() }
      }).catch(() => {});
      
      this.notificationsGateway.sendToUser(order.errander.toString(), {
        type: 'SUBSTITUTE_RESOLVED',
        title: 'Substitute Accepted',
        body: `Student accepted ${substituteObj.name}`,
        data: { orderId: order._id }
      });
    }

    return order;
  }

  // ─── Proactive Order Delay Management ────────────────
  async reportOrderDelay(
    orderId: string,
    delayMinutes: number,
    reason: string = 'High order volume at vendor kitchen',
    user?: any,
  ): Promise<Order> {
    const order = await this.orderModel.findById(orderId).populate([
      { path: 'customer', select: 'firstName lastName phone email' },
      { path: 'vendor', select: 'storeName phone owner' },
      { path: 'errander', select: 'firstName lastName phone' },
    ]);
    if (!order) throw new NotFoundException('Order not found');

    order.statusHistory.push({
      status: order.status,
      timestamp: new Date(),
      note: `Delay Reported: +${delayMinutes} mins (${reason})`,
    });

    await order.save();

    // 1. Send empathetic WhatsApp delay alert to customer & alert CS desk
    await this.notificationsService.sendOrderDelayWhatsApp(order, delayMinutes, reason);

    // 2. Broadcast live WebSocket event to student tracking view
    const customerId = (order.customer as any)?._id || order.customer;
    if (customerId) {
      this.notificationsGateway.sendToUser(customerId.toString(), {
        type: 'ORDER_DELAYED',
        title: 'Delivery Delay Notice ⏱️',
        body: `Order #${order.orderNumber} is delayed by ~${delayMinutes} mins: ${reason}`,
        data: { orderId: order._id, delayMinutes, reason },
      });
    }

    return order;
  }

}

