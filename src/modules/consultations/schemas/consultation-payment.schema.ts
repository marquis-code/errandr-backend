import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type ConsultationPaymentDocument = ConsultationPayment & Document;

/**
 * A consultation paid by card, not wallet.
 *
 * Most students do not keep money in a wallet; that does not mean they cannot pay. The intent is recorded before Paystack is called, so a payment can be
 * verified later without trusting the client, and so a retry cannot charge twice.
 */
@Schema({ timestamps: true })
export class ConsultationPayment {
  _id?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'User', required: true, index: true })
  customer: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Vendor', required: true })
  vendor: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'ConsultationOffering', required: true })
  offering: Types.ObjectId;

  @Prop({ type: Number, required: true })
  amount: number;

  @Prop({ type: String, required: true, unique: true })
  reference: string;

  @Prop({ type: String, enum: ['pending', 'paid', 'failed', 'refunded'], default: 'pending', index: true })
  status: 'pending' | 'paid' | 'failed' | 'refunded';

  @Prop({ type: Date, default: null })
  scheduledAt?: Date | null;

  @Prop({ type: Types.ObjectId, ref: 'PharmacyConversation', default: null })
  conversation?: Types.ObjectId | null;

  @Prop({ type: String, default: '' })
  failureReason?: string;

  @Prop({ type: Date, default: null })
  refundedAt?: Date | null;
}

export const ConsultationPaymentSchema = SchemaFactory.createForClass(ConsultationPayment);
