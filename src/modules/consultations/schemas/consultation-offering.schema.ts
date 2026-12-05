import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type ConsultationOfferingDocument = ConsultationOffering & Document;

/**
 * What a pharmacist charges to spend time with you.
 *
 * A consultation is not a product: it has a duration, a price and a way of taking place, and it is sold by the clock rather than by the
 * pack. Each pharmacy sets its own — some charge nothing and use it as a service, some charge per fifteen minutes.
 */
@Schema({ timestamps: true })
export class ConsultationOffering {
  _id?: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Vendor', required: true, index: true })
  vendor: Types.ObjectId;

  @Prop({ type: String, required: true, trim: true })
  title: string;

  @Prop({ type: String, default: '' })
  description?: string;

  @Prop({ type: Number, required: true, min: 5, max: 240 })
  durationMinutes: number;

  @Prop({ type: Number, required: true, min: 0 })
  price: number;

  @Prop({ type: String, enum: ['chat', 'call', 'video', 'in_person'], default: 'chat' })
  mode: 'chat' | 'call' | 'video' | 'in_person';

  @Prop({ type: Boolean, default: true })
  isActive: boolean;

  @Prop({ type: Number, default: 0 })
  sortOrder: number;
}

export const ConsultationOfferingSchema = SchemaFactory.createForClass(ConsultationOffering);
ConsultationOfferingSchema.index({ vendor: 1, isActive: 1, sortOrder: 1 });
