import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export type StockMovementDocument = StockMovement & Document;

/**
 * Every change to a shelf, kept forever.
 *
 * "We counted 60 on Monday and 40 on Friday" is only answerable if writes are recorded rather than overwritten. This is append-only: nothing updates a movement,
 * so a discrepancy has a history instead of a shrug.
 */
@Schema({ timestamps: true })
export class StockMovement {
  @Prop({ type: Types.ObjectId, ref: 'Vendor', required: true, index: true })
  vendor: Types.ObjectId;

  @Prop({ type: Types.ObjectId, ref: 'Product', required: true, index: true })
  product: Types.ObjectId;

  @Prop({ type: String, default: '' })
  productName?: string;

  @Prop({ type: String, default: '' })
  variant?: string;

  /** Units added (positive) or removed (negative), in base units. */
  @Prop({ type: Number, required: true })
  delta: number;

  @Prop({ type: Number, default: null })
  before?: number | null;

  @Prop({ type: Number, default: null })
  after?: number | null;

  @Prop({ type: String, enum: ['sale', 'manual', 'restock', 'count', 'refund'], default: 'sale', index: true })
  reason: 'sale' | 'manual' | 'restock' | 'count' | 'refund';

  @Prop({ type: String, default: '' })
  orderId?: string;

  @Prop({ type: String, default: '' })
  actor?: string;
}

export const StockMovementSchema = SchemaFactory.createForClass(StockMovement);
StockMovementSchema.index({ vendor: 1, createdAt: -1 });
StockMovementSchema.index({ product: 1, createdAt: -1 });
