import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum ErranderStatus {
  AVAILABLE = 'available',
  BUSY = 'busy',
  OFFLINE = 'offline',
}

@Schema({ timestamps: true })
export class Errander extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true, unique: true })
  user: Types.ObjectId;

  @Prop({ type: String, enum: ErranderStatus, default: ErranderStatus.OFFLINE })
  status: ErranderStatus;

  /**
   * When this rider was last seen using the app.
   *
   * 'available' alone says nothing — a rider who force-closed the app a week ago still has it
   * set. Availability is only meaningful next to a recent heartbeat.
   */
  lastActiveAt?: Date;

  @Prop({
    type: {
      type: String,
      enum: ['Point'],
      default: 'Point',
    },
    coordinates: {
      type: [Number],
      default: [0, 0],
    },
  })
  currentLocation: {
    type: string;
    coordinates: number[];
  };

  @Prop({ default: 0 })
  totalDeliveries: number;

  @Prop({ default: 0 })
  totalEarnings: number;

  @Prop({ default: 0 })
  rating: number;

  @Prop({ default: 0 })
  totalRatings: number;

  @Prop({ default: true })
  isApproved: boolean;

  @Prop({ default: false })
  isVerified: boolean;

  @Prop({ type: String })
  school: string;

  // Campus tenancy — links rider to an institution
  @Prop({ type: Types.ObjectId, ref: 'Institution', index: true })
  institution: Types.ObjectId;

  @Prop()
  matricNumber: string;

  @Prop({ default: 1 })
  verificationLevel: number; // 1: Window Shopper, 2: Basic, 3: Pro

  /** Declared by the rider: they carry an insulated bag for cold-chain medicine. */
  @Prop({ default: false })
  hasColdChainBag: boolean;

  @Prop()
  idCardImage: string;

  @Prop()
  selfieImage: string;

  @Prop()
  ninSlipImage: string;

  @Prop()
  ninNumber: string;

  @Prop({ type: String, enum: ['pending', 'reviewing', 'approved', 'rejected'], default: 'pending' })
  verificationStatus: string;

  @Prop()
  rejectionReason: string;

  @Prop({ type: Object })
  guarantorDetails: {
    name: string;
    phone: string;
    relationship: string;
  };

  @Prop()
  bankName: string;

  @Prop()
  accountNumber: string;

  @Prop()
  accountName: string;

  @Prop({ type: Types.ObjectId, ref: 'Order' })
  currentOrder: Types.ObjectId;

  @Prop({ type: [{ type: Types.ObjectId, ref: 'Order' }], default: [] })
  batchOrders: Types.ObjectId[];

  @Prop({ type: [Types.ObjectId], ref: 'Order', default: [] })
  orderHistory: Types.ObjectId[];
}

export const ErranderSchema = SchemaFactory.createForClass(Errander);
ErranderSchema.index({ currentLocation: '2dsphere' });
ErranderSchema.index({ status: 1 });
