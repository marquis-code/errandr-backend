import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type PharmacyConversationDocument = PharmacyConversation & Document;

/**
 * One question, one pharmacist, one thread.
 *
 * "Is this safe with what I already take?" is a clinical question, so it goes to a human. The
 * thread is attached to the product and, once it exists, to the order — which is what lets the
 * pharmacist see the whole picture instead of answering in isolation.
 */
@Schema({ timestamps: true })
export class PharmacyConversation {
  _id?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  customer: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Vendor', required: true, index: true })
  vendor: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Product', default: null })
  product?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Order', default: null })
  order?: Types.ObjectId;

  @Prop({ type: String, default: 'Medication question' })
  subject: string;

  @Prop({
    type: [
      {
        sender: { type: String, enum: ['customer', 'pharmacist', 'bot'], required: true },
        senderName: { type: String, default: '' },
        body: { type: String, required: true },
        /*
         * Photos of a rash, the box, the prescription, a screenshot of a dosage. A clinical conversation over text alone asks the
         * pharmacist to guess, and the customer to describe a blister in words.
         */
        attachments: {
          type: [
            {
              url: { type: String, required: true },
              type: { type: String, enum: ['image', 'file'], default: 'image' },
              name: { type: String, default: '' },
            },
          ],
          default: [],
        },
        at: { type: Date, default: Date.now },
      },
    ],
    default: [],
  })
  messages: Array<{ sender: 'customer' | 'pharmacist' | 'bot'; senderName?: string; body: string; at?: Date }>;

  @Prop({ type: String, enum: ['open', 'answered', 'closed'], default: 'open', index: true })
  status: 'open' | 'answered' | 'closed';

  @Prop({ type: Boolean, default: false })
  flaggedForReview: boolean;

  @Prop({ type: Date, default: null })
  lastMessageAt?: Date;

  /** Set when the thread was opened by paying for a consultation. */
  @Prop({
    type: {
      offeringId: { type: Types.ObjectId, ref: 'ConsultationOffering' },
      title: { type: String, default: '' },
      minutes: { type: Number, default: 0 },
      amount: { type: Number, default: 0 },
      paidAt: { type: Date, default: null },
      expiresAt: { type: Date, default: null },
      mode: { type: String, enum: ['chat', 'call', 'video', 'in_person'], default: 'chat' },
      scheduledAt: { type: Date, default: null },
      status: { type: String, enum: ['paid', 'in_progress', 'completed', 'no_show', 'refunded'], default: 'paid' },
      startedAt: { type: Date, default: null },
      completedAt: { type: Date, default: null },
      checkInCode: { type: String, default: '' },
      videoRoom: { type: String, default: '' },
      videoLink: { type: String, default: '' },
      checkedInAt: { type: Date, default: null },
      platformFee: { type: Number, default: 0 },
      serviceFee: { type: Number, default: 0 },
      total: { type: Number, default: 0 },
      vendorPayout: { type: Number, default: 0 },
      refundedAt: { type: Date, default: null },
      refundAmount: { type: Number, default: 0 },
    },
    default: null,
  })
  consultation?: {
    offeringId?: Types.ObjectId;
    title?: string;
    minutes?: number;
    amount?: number;
    paidAt?: Date | null;
    expiresAt?: Date | null;
    mode?: 'chat' | 'call' | 'video' | 'in_person';
    scheduledAt?: Date | null;
    status?: 'paid' | 'in_progress' | 'completed' | 'no_show' | 'refunded';
    startedAt?: Date | null;
    completedAt?: Date | null;
    checkInCode?: string;
    videoRoom?: string;
    videoLink?: string;
    checkedInAt?: Date | null;
    platformFee?: number;
    serviceFee?: number;
    total?: number;
    vendorPayout?: number;
    refundedAt?: Date | null;
    refundAmount?: number;
  } | null;

  /** Nudges from the customer when the pharmacy has gone quiet. Rate-limited at the service level. */
  @Prop({ type: Date, default: null })
  lastPingAt?: Date | null;

  @Prop({ type: Number, default: 0 })
  pingCount?: number;

  /** When each side last opened the thread. Unread is counted from these, not from a boolean. */
  @Prop({ type: Date, default: null })
  customerReadAt?: Date;

  @Prop({ type: Date, default: null })
  vendorReadAt?: Date;
}

export const PharmacyConversationSchema = SchemaFactory.createForClass(PharmacyConversation);
PharmacyConversationSchema.index({ vendor: 1, status: 1, lastMessageAt: -1 });
