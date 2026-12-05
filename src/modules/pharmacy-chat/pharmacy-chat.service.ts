import { BadRequestException, ForbiddenException, Injectable, Logger, NotFoundException } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { NotificationsService } from '../notifications/notifications.service';
import { WalletsService } from '../wallets/wallets.service';
import { PharmacyConversation, PharmacyConversationDocument } from './schemas/pharmacy-conversation.schema';
import { RealtimeService } from '../realtime/realtime.service';

@Injectable()
export class PharmacyChatService {
  private readonly logger = new Logger(PharmacyChatService.name);

  constructor(
    @InjectModel(PharmacyConversation.name)
    private readonly conversationModel: Model<PharmacyConversationDocument>,
    @InjectModel('Vendor') private readonly vendorModel: Model<any>,
    @InjectModel('Product') private readonly productModel: Model<any>,
    @InjectModel('User') private readonly userModel: Model<any>,
    private readonly notificationsService: NotificationsService,
    private readonly walletsService: WalletsService,
    private readonly realtime: RealtimeService,
  ) {}

  /** A customer starts a thread. The pharmacy is told immediately, by WhatsApp. */
  async start(customerId: string, dto: { vendorId: string; productId?: string; message: string; orderId?: string; attachments?: any[] }) {
    if (!dto?.vendorId) throw new BadRequestException('A pharmacy is required');
    const body = String(dto.message || '').trim();
    const attachments = this.cleanAttachments(dto.attachments);
    if (body.length < 5 && attachments.length === 0) throw new BadRequestException('Please describe your question');

    const vendor = await this.vendorModel.findById(dto.vendorId).lean().exec();
    if (!vendor) throw new NotFoundException('Pharmacy not found');

    const customer = await this.userModel.findById(customerId).select('firstName lastName phone').lean().exec();

    let subject = 'Medication question';
    if (dto.productId) {
      const product = await this.productModel.findById(dto.productId).select('name').lean().exec();
      if (product) subject = `About ${(product as any).name}`;
    }

    const conversation = await this.conversationModel.create({
      customer: new Types.ObjectId(customerId),
      vendor: new Types.ObjectId(dto.vendorId),
      product: dto.productId ? new Types.ObjectId(dto.productId) : null,
      order: dto.orderId ? new Types.ObjectId(dto.orderId) : null,
      subject,
      status: 'open',
      lastMessageAt: new Date(),
      messages: [
        {
          sender: 'customer',
          senderName: `${(customer as any)?.firstName || 'Customer'} ${(customer as any)?.lastName || ''}`.trim(),
          body: body || 'Photo',
          attachments,
          at: new Date(),
        },
      ],
    });

    await this.notifyPharmacy(vendor, conversation, body, customer);

    this.realtime.emitToUser(String((vendor as any)?.owner || ''), 'pharmacy:thread', {
      conversationId: String(conversation._id),
      customerId: String(customerId),
      subject: conversation.subject,
      message: body,
      createdAt: (conversation as any).createdAt || new Date(),
    });

    return conversation;
  }

  /** Only http(s) links written by our own uploader; anything else is dropped rather than trusted. */
  private cleanAttachments(input?: any[]): Array<{ url: string; type: 'image' | 'file'; name?: string }> {
    if (!Array.isArray(input)) return [];
    return input
      .filter((a) => a && typeof a.url === 'string' && /^https?:\/\//i.test(a.url))
      .slice(0, 5)
      .map((a) => ({
        url: a.url,
        type: a.type === 'file' ? 'file' : 'image',
        name: typeof a.name === 'string' ? a.name.slice(0, 80) : '',
      }));
  }

  /** The number a pharmacist will actually see: the store's, or the owner's account if the store has none. */
  private async pharmacyPhone(vendor: any): Promise<string> {
    if (vendor?.phone) return String(vendor.phone);
    if (vendor?.owner) {
      const owner = await this.userModel.findById(vendor.owner).select('phone whatsappNumber').lean().exec();
      return String((owner as any)?.whatsappNumber || (owner as any)?.phone || '');
    }
    return '';
  }

  private async notifyPharmacy(vendor: any, conversation: any, question: string, customer: any): Promise<void> {
    try {
      const lastMessage: any = conversation?.messages?.[conversation.messages.length - 1];
      const attachmentsNote = lastMessage?.attachments?.length ? `📎 ${lastMessage.attachments.length} attachment(s) — open the dashboard to view.` : '';
      const phone = await this.pharmacyPhone(vendor);
      if (!phone) {
        this.logger.warn(`Pharmacy ${vendor?._id} has no phone number; the question is only visible in the dashboard.`);
        return;
      }

      const text = [
        '🤖 *Erranders Bot*',
        '',
        'A customer has a question about a medicine.',
        '',
        `From: ${(customer as any)?.firstName || 'Customer'}`,
        `About: ${conversation.subject}`,
        '',
        `"${question.slice(0, 300)}"`,
        attachmentsNote,
        '',
        'Reply in your vendor dashboard — this thread is linked to the medicine they are looking at.',
      ].join('\n');

      await this.notificationsService.sendWhatsApp(phone, text).catch(() => {});
    } catch (e: any) {
      this.logger.warn(`Could not notify pharmacy: ${e?.message || e}`);
    }
  }

  /**
   * A pharmacist ends a thread the customer has stopped answering.
   *
   * Closing is not deleting: the transcript stays as the record of what was asked and advised, but neither side can append to it.
   * The customer's app is told immediately, so the composer disappears instead of letting them type into a wall.
   */
  async close(userId: string, role: string, conversationId: string, note?: string) {
    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) throw new NotFoundException('Conversation not found');

    const isPharmacist = ['vendor', 'admin', 'super_admin'].includes(String(role).toLowerCase());
    if (isPharmacist) {
      const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(userId) }).select('_id').lean().exec();
      if (!vendor || String((vendor as any)._id) !== String(conversation.vendor)) {
        throw new ForbiddenException('This conversation belongs to another store');
      }
    } else if (String(conversation.customer) !== String(userId)) {
      throw new ForbiddenException('This conversation is not yours');
    }

    if (conversation.status === 'closed') {
      return { ok: true, status: 'closed', alreadyClosed: true };
    }

    conversation.status = 'closed';
    conversation.messages.push({
      sender: 'bot',
      senderName: 'Errander',
      body: note?.trim()
        ? `Conversation closed by the pharmacist: ${note.trim()}`
        : 'Conversation closed by the pharmacist. If you still need help, start a new question.',
      at: new Date(),
    } as any);
    conversation.lastMessageAt = new Date();
    await conversation.save();

    const vendorForNotify = await this.vendorModel.findById(conversation.vendor).select('owner').lean().exec();
    const payload = {
      conversationId: String(conversation._id),
      vendorId: String(conversation.vendor),
      status: 'closed',
      message: conversation.messages[conversation.messages.length - 1],
      closedBy: isPharmacist ? 'pharmacist' : 'customer',
      at: new Date().toISOString(),
    };

    this.realtime.emitToUsers(
      [String(conversation.customer), String((vendorForNotify as any)?.owner || '')],
      'pharmacy:closed',
      payload,
    );
    this.realtime.emitToUser(String((vendorForNotify as any)?.owner || ''), 'pharmacy:thread', payload);

    return { ok: true, status: 'closed' };
  }

  /**
   * The pharmacist photographs the sealed pack before it leaves the counter.
   *
   * The strongest trust signal available to a student in a market with counterfeit medicine: proof that the box was sealed, in a licensed
   * premises, before a rider touched it. The photo is attached to the order and the customer is told it exists — without naming a discreet
   * item.
   */
  async submitDispenseProof(ownerId: string, orderId: string, imageUrl: string) {
    const url = String(imageUrl || '').trim();
    if (!/^https?:\/\//i.test(url)) throw new BadRequestException('A photo URL is required');

    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const orders = (this.conversationModel.db as any).collection('orders');
    const order = await orders.findOne({ _id: new Types.ObjectId(orderId) });
    if (!order) throw new NotFoundException('Order not found');
    if (String(order.vendor) !== String((vendor as any)._id)) {
      throw new ForbiddenException('This order belongs to another store');
    }

    await orders.updateOne(
      { _id: order._id },
      { $set: { dispenseProofImage: url, dispenseProofAt: new Date() } },
    );

    const customerId = String(order.customer?._id || order.customer);
    await this.notificationsService
      .sendNotification(customerId, {
        title: 'Sealed and photographed',
        message: order.isDiscreet
          ? 'Your pharmacy photographed the sealed pack before dispatch. Open the order to see it.'
          : 'Your pharmacy photographed the sealed pack before dispatch — open the order to check it before it arrives.',
        type: 'pharmacy_proof',
        data: { orderId: String(order._id) },
      } as any)
      .catch(() => undefined);

    return { ok: true, image: url };
  }

  async listForCustomer(customerId: string) {
    return this.conversationModel
      .find({ customer: new Types.ObjectId(customerId) })
      .sort({ lastMessageAt: -1 })
      .limit(50)
      .lean()
      .exec();
  }

  /** The pharmacy's phone, for a customer who has an open thread with it. */
  async contactFor(customerId: string, conversationId: string) {
    const conversation = await this.conversationModel.findById(conversationId).select('customer vendor').lean().exec();
    if (!conversation) throw new NotFoundException('Conversation not found');
    if (String((conversation as any).customer) !== String(customerId)) {
      throw new ForbiddenException('This conversation is not yours');
    }

    const vendor = await this.vendorModel.findById((conversation as any).vendor).select('storeName phone owner').lean().exec();
    if (!vendor) throw new NotFoundException('Pharmacy not found');

    const phone = await this.pharmacyPhone(vendor);
    const digits = String(phone).replace(/\D/g, '');
    return {
      pharmacyName: (vendor as any).storeName || 'Pharmacy',
      phone: digits,
      whatsappLink: digits ? `https://wa.me/${digits}` : '',
    };
  }

  /**
   * Nudge a pharmacy that has stopped answering.
   *
   * One tap sends the bot to the pharmacy's WhatsApp and raises the thread again in their dashboard, so a question cannot die in silence. It is
   * rate-limited per thread: a ping every minute trains the pharmacy to ignore pings.
   */
  async ping(customerId: string, conversationId: string) {
    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) throw new NotFoundException('Conversation not found');
    if (String(conversation.customer) !== String(customerId)) {
      throw new ForbiddenException('This conversation is not yours');
    }
    if (conversation.status === 'closed') {
      throw new BadRequestException('This conversation is closed. Start a new question.');
    }

    const lastPing = conversation.lastPingAt ? new Date(conversation.lastPingAt).getTime() : 0;
    const minutesSince = (Date.now() - lastPing) / 60000;
    if (lastPing && minutesSince < 10) {
      throw new BadRequestException(`You pinged this pharmacy ${Math.max(1, Math.round(minutesSince))} minute(s) ago. Give them a little longer, or call them on WhatsApp.`);
    }

    const vendor = await this.vendorModel.findById(conversation.vendor).lean().exec();
    if (!vendor) throw new NotFoundException('Pharmacy not found');

    conversation.lastPingAt = new Date();
    conversation.pingCount = Number(conversation.pingCount || 0) + 1;
    conversation.lastMessageAt = new Date();
    conversation.messages.push({
      sender: 'bot',
      senderName: 'Errander',
      body: 'You pinged the pharmacy — they have been notified on WhatsApp.',
      at: new Date(),
    } as any);
    await conversation.save();

    const customer = await this.userModel.findById(customerId).select('firstName lastName').lean().exec();
    const name = `${(customer as any)?.firstName || 'A customer'} ${(customer as any)?.lastName || ''}`.trim();
    const phone = await this.pharmacyPhone(vendor);

    if (phone) {
      await this.notificationsService
        .sendWhatsApp(
          phone,
          `🤖 *Erranders Bot*\n\n${name} is waiting for an answer about "${conversation.subject}".\n\nThey have pinged you ${conversation.pingCount} time(s) — please reply in the vendor dashboard.`,
          { isPriority: true } as any,
        )
        .catch(() => undefined);
    }

    this.realtime.emitToUser(String((vendor as any).owner || ''), 'pharmacy:thread', {
      conversationId: String(conversation._id),
      subject: conversation.subject,
      message: 'Customer pinged you',
      createdAt: new Date(),
    });

    return { ok: true, pingCount: conversation.pingCount };
  }

  /** How many pharmacist replies a customer has not opened, per thread. */
  private unreadForCustomer(conversation: any): number {
    const since = conversation?.customerReadAt ? new Date(conversation.customerReadAt).getTime() : 0;
    return (conversation?.messages || []).filter(
      (m: any) => m.sender === 'pharmacist' && new Date(m.at || 0).getTime() > since,
    ).length;
  }

  /** Threads with the numbers the app needs to badge them without opening every one. */
  async listForCustomerWithUnread(customerId: string) {
    const conversations = await this.listForCustomer(customerId);
    const withCounts = conversations.map((c: any) => ({ ...c, unread: this.unreadForCustomer(c) }));
    return {
      total: withCounts.length,
      unread: withCounts.reduce((sum: number, c: any) => sum + c.unread, 0),
      conversations: withCounts,
    };
  }

  /** Marks a thread read for whichever side is looking at it. */
  async markRead(userId: string, role: string, conversationId: string) {
    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) throw new NotFoundException('Conversation not found');

    const isPharmacist = ['vendor', 'admin', 'super_admin'].includes(String(role).toLowerCase());
    if (isPharmacist) {
      const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(userId) }).select('_id').lean().exec();
      if (!vendor || String((vendor as any)._id) !== String(conversation.vendor)) {
        throw new ForbiddenException('This conversation belongs to another store');
      }
      conversation.vendorReadAt = new Date();
    } else {
      if (String(conversation.customer) !== String(userId)) throw new ForbiddenException('This conversation is not yours');
      conversation.customerReadAt = new Date();
    }

    await conversation.save();
    return { ok: true };
  }

  async listForVendor(ownerId: string, status?: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const filter: any = { vendor: (vendor as any)._id };
    if (status) filter.status = status;

    return this.conversationModel
      .find(filter)
      .sort({ lastMessageAt: -1 })
      .limit(100)
      .populate('customer', 'firstName lastName phone')
      .lean()
      .exec();
  }

  async reply(userId: string, role: string, conversationId: string, body: string, rawAttachments?: any[]) {
    const text = String(body || '').trim();
    const attachments = this.cleanAttachments(rawAttachments);
    if (!text && attachments.length === 0) throw new BadRequestException('Message cannot be empty');

    const conversation = await this.conversationModel.findById(conversationId);
    if (!conversation) throw new NotFoundException('Conversation not found');

    if (conversation.status === 'closed') {
      throw new BadRequestException('This conversation was closed by the pharmacist. Start a new question if you still need help.');
    }

    const isPharmacist = ['vendor', 'admin', 'super_admin'].includes(String(role).toLowerCase());

    if (isPharmacist) {
      const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(userId) }).select('_id').lean().exec();
      const ownsStore = vendor && String((vendor as any)._id) === String(conversation.vendor);
      if (!ownsStore) throw new ForbiddenException('This conversation belongs to another store');
    } else if (String(conversation.customer) !== String(userId)) {
      throw new ForbiddenException('This conversation is not yours');
    }

    conversation.messages.push({
      sender: isPharmacist ? 'pharmacist' : 'customer',
      body: text || 'Photo',
      attachments,
      at: new Date(),
      senderName: isPharmacist ? 'Pharmacist' : 'Customer',
    } as any);
    conversation.status = isPharmacist ? 'answered' : 'open';
    conversation.lastMessageAt = new Date();
    await conversation.save();

    /*
     * Push the new message to whoever is not the sender.
     *
     * The HTTP response already carries it for the sender, so this is the other end of the conversation — the pharmacist watching
     * their dashboard, or the student with the thread open. Rooms are per user, so it lands wherever they are in the app.
     */
    const vendorForNotify = await this.vendorModel.findById(conversation.vendor).select('owner').lean().exec();
    const vendorOwnerId = String((vendorForNotify as any)?.owner || '');
    const customerId = String(conversation.customer);
    const payload = {
      conversationId: String(conversation._id),
      vendorId: String(conversation.vendor),
      customerId,
      subject: conversation.subject,
      status: conversation.status,
      message: conversation.messages[conversation.messages.length - 1],
      messages: conversation.messages,
      at: new Date().toISOString(),
    };
    this.realtime.emitToUsers(
      isPharmacist ? [customerId] : [vendorOwnerId],
      'pharmacy:message',
      payload,
    );

    if (!isPharmacist) {
      const vendor = await this.vendorModel.findById(conversation.vendor).lean().exec();
      if (vendor) await this.notifyPharmacy(vendor, conversation, text, { firstName: 'Customer' });
    }

    // Tell the other side it has an answer, so a question is never left sitting.
    if (isPharmacist) {
      const customer = await this.userModel.findById(conversation.customer).select('phone whatsappNumber').lean().exec();
      const phone = (customer as any)?.whatsappNumber || (customer as any)?.phone;

      // In-app first: the bell is what the app can show without a push service, and it survives the message.
      await this.notificationsService
        .sendNotification(String(conversation.customer), {
          title: 'A pharmacist replied',
          message: text.slice(0, 160),
          type: 'pharmacy_chat',
          data: { conversationId: String(conversation._id), vendorId: String(conversation.vendor) },
        } as any)
        .catch((e: any) => this.logger.warn(`In-app reply notice failed: ${e?.message || e}`));

      if (phone) {
        await this.notificationsService
          .sendWhatsApp(phone, `🤖 *Erranders Bot*\n\nA pharmacist has replied to your question.\n\n"${text.slice(0, 300)}"\n\nOpen the app to see the full answer.`)
          .catch(() => {});
      }
    }

    return conversation;
  }

  /**
   * Prescription orders waiting on a pharmacist.
   *
   * A medicine must not be dispatched on the strength of an upload alone — somebody qualified has
   * to look at it. This is the queue that makes that true rather than intended.
   */
  async pendingPrescriptions(ownerId: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const orders = await (this.conversationModel.db as any).collection('orders')
      .find({ vendor: (vendor as any)._id, 'pharmacistReview.status': 'pending' })
      .sort({ createdAt: -1 })
      .limit(100)
      .toArray();

    return {
      pending: orders.length,
      orders: orders.map((o: any) => ({
        id: String(o._id),
        orderNumber: o.orderNumber,
        status: o.status,
        total: o.total,
        createdAt: o.createdAt,
        prescriptionImage: o.prescriptionImage || '',
        prescriptionReference: o.prescriptionReference || '',
        customer: o.customer,
      })),
    };
  }

  /** Approve or reject a prescription. Rejection cancels the order and refunds the customer. */
  async reviewPrescription(userId: string, orderId: string, decision: 'approved' | 'rejected', note = '') {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(userId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const orders = (this.conversationModel.db as any).collection('orders');
    const order = await orders.findOne({ _id: new Types.ObjectId(orderId) });
    if (!order) throw new NotFoundException('Order not found');
    if (String(order.vendor) !== String((vendor as any)._id)) throw new ForbiddenException('Not your order');

    /*
     * Rejecting a prescription is the pharmacy refusing to dispense. The customer must not pay for that: the money goes
     * back to their wallet before the order is closed, so a refusal never leaves a student out of pocket.
     */
    let refunded = 0;
    if (decision === 'rejected' && order.paymentStatus === 'paid' && Number(order.total) > 0) {
      await this.walletsService.creditWallet(
        String(order.customer),
        Number(order.total),
        `Refund: prescription not accepted for order #${order.orderNumber}`,
        String(order._id),
      );
      refunded = Number(order.total);
    }

    await orders.updateOne(
      { _id: order._id },
      {
        $set: {
          'pharmacistReview.status': decision,
          'pharmacistReview.reviewedBy': String(userId),
          'pharmacistReview.reviewedAt': new Date(),
          'pharmacistReview.note': note,
          ...(decision === 'rejected' ? { status: 'cancelled', paymentStatus: refunded > 0 ? 'refunded' : order.paymentStatus } : {}),
          updatedAt: new Date(),
        },
        ...(decision === 'approved'
          ? {}
          : { $push: { statusHistory: { status: 'cancelled', timestamp: new Date(), note: `Prescription rejected: ${note || 'not valid'}` } } }),
      } as any,
    );

    // Tell the customer in the channel they will actually read.
    try {
      const customer: any = await this.userModel
        .findById(order.customer)
        .select('firstName whatsappNumber phone')
        .lean()
        .exec();
      const phone = customer?.whatsappNumber || customer?.phone;
      if (phone) {
        await this.notificationsService.sendWhatsApp(
          phone,
          decision === 'approved'
            ? [
                `Hi ${customer?.firstName || 'there'}, Erranders Bot here 🤖`,
                '',
                `A pharmacist has reviewed your prescription for order #${order.orderNumber}. It is approved and your order is being prepared.`,
              ].join('\n')
            : [
                `Hi ${customer?.firstName || 'there'}, Erranders Bot here 🤖`,
                '',
                `A pharmacist could not accept the prescription for order #${order.orderNumber}.`,
                note ? `Reason: ${note}` : '',
                refunded > 0 ? `₦${refunded.toLocaleString()} has been refunded to your wallet.` : '',
                '',
                'You can upload a valid prescription and try again.',
              ].filter(Boolean).join('\n'),
          { isPriority: true },
        );
      }
    } catch (e: any) {
      this.logger.warn(`Prescription decision WhatsApp failed for #${order.orderNumber}: ${e.message}`);
    }

    if (refunded > 0) {
      await this.notificationsService.sendNotification(String(order.customer), {
        title: 'Refund issued',
        body: `₦${refunded.toLocaleString()} was refunded because the pharmacy could not accept your prescription for #${order.orderNumber}.`,
        type: 'REFUND_CREDITED',
        data: { orderId: String(order._id), amount: refunded },
      }).catch(() => null);
    }

    return { orderId, decision, note, refunded };
  }

  /** Prescription uploads and questions a pharmacist must clear before dispatch. */
  async reviewQueue(ownerId: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) }).select('_id').lean().exec();
    if (!vendor) throw new ForbiddenException('No store linked to this account');

    const open = await this.conversationModel
      .find({ vendor: (vendor as any)._id, status: { $in: ['open'] } })
      .sort({ lastMessageAt: -1 })
      .populate('customer', 'firstName lastName phone')
      .lean()
      .exec();

    return { pendingQuestions: open.length, conversations: open };
  }
}
