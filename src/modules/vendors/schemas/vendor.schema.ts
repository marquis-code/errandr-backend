import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types } from 'mongoose';

export enum VendorCategory {
  // Physical Products
  RESTAURANT = 'restaurant',
  EATERY = 'eatery',
  SNACKS = 'snacks',
  DRINKS = 'drinks',
  GROCERIES = 'groceries',
  BAKERY = 'bakery',
  PHARMACY = 'pharmacy',
  STATIONERY = 'stationery',
  
  // Services
  HAIR_SALON = 'hair_salon',
  NAILS = 'nails',
  EYEBROWS_LASHES = 'eyebrows_lashes',
  BEAUTY_SALON = 'beauty_salon',
  MEDSPA = 'medspa',
  BARBER = 'barber',
  MASSAGE = 'massage',
  SPA_SAUNA = 'spa_sauna',
  WAXING_SALON = 'waxing_salon',
  TATTOOING_PIERCING = 'tattooing_piercing',
  TANNING_STUDIO = 'tanning_studio',
  FITNESS_RECOVERY = 'fitness_recovery',
  PHYSICAL_THERAPY = 'physical_therapy',
  HEALTH_PRACTICE = 'health_practice',
  PET_GROOMING = 'pet_grooming',

  // Trades that come to you. Without these, pest control had nowhere to live and was
  // filed under 'other', which is why a fumigation business rendered like a generic shop.
  FUMIGATION = 'fumigation',
  CLEANING = 'cleaning',
  LAUNDRY = 'laundry',
  MOVING = 'moving',
  TUTORING = 'tutoring',
  TECH_REPAIR = 'tech_repair',
  BARBING = 'barbing',

  OTHER = 'other',
}

export enum BusinessType {
  PHYSICAL_PRODUCT = 'physical_product',
  SERVICE_PROVIDER = 'service_provider',
  HYBRID = 'hybrid',
}

export enum ServiceLocation {
  PHYSICAL_LOCATION = 'physical_location',
  MOBILE_OPERATOR = 'mobile_operator',
  VIRTUAL_ONLINE = 'virtual_online',
  NONE = '',
}

export enum TeamSize {
  INDEPENDENT = 'independent',
  TWO_TO_FIVE = '2-5',
  SIX_TO_TEN = '6-10',
  ELEVEN_TO_TWENTY = '11-20',
  TWENTY_PLUS = '20+',
  NONE = '',
}

export enum VendorStatus {
  PENDING = 'pending',
  APPROVED = 'approved',
  SUSPENDED = 'suspended',
  REJECTED = 'rejected',
}

export enum VendorType {
  MINI_MART = 'mini-mart',
  RESTAURANT = 'restaurant',
  SINGLE_CATEGORY = 'single-category',
  // A pharmacy is not a mini-mart with different branding: it carries prescription-only stock,
  // expiry-dated products and premises that must be licensed. Giving it its own type is what lets
  // checkout, onboarding and messaging treat it differently.
  PHARMACY = 'pharmacy',
}

@Schema({
  timestamps: true,
  toJSON: {
    transform: (doc: any, ret: any) => {
      if (ret.businessType === BusinessType.SERVICE_PROVIDER) {
        delete ret.deliveryFee;
        delete ret.baseDeliveryFee;
        delete ret.packagingFee;
        delete ret.packs;
        delete ret.minimumOrder;
      }
      return ret;
    },
  },
  toObject: {
    transform: (doc: any, ret: any) => {
      if (ret.businessType === BusinessType.SERVICE_PROVIDER) {
        delete ret.deliveryFee;
        delete ret.baseDeliveryFee;
        delete ret.packagingFee;
        delete ret.packs;
        delete ret.minimumOrder;
      }
      return ret;
    },
  },
})
export class Vendor extends Document {
  @Prop({ type: Types.ObjectId, ref: 'User', required: true })
  owner: Types.ObjectId;

  @Prop({ required: true })
  storeName: string;

  @Prop({ unique: true, sparse: true, lowercase: true, trim: true })
  subdomain: string;

  @Prop()
  description: string;

  @Prop()
  logo: string;

  @Prop()
  banner: string;

  @Prop()
  brandColor: string;

  @Prop({ required: true })
  category: string;
  
  @Prop({ type: String, enum: VendorType, default: VendorType.RESTAURANT })
  vendorType: VendorType;

  @Prop({ type: [String], default: [] })
  tags: string[];

  @Prop()
  phone: string;

  @Prop()
  address: string;

  /** Pharmacy regulatory details. Required before a pharmacy vendor can be approved. */
  @Prop({
    type: {
      pcnPremisesLicence: String,
      superintendentPharmacist: String,
      superintendentRegNumber: String,
      licenceExpiresAt: Date,
    },
    default: null,
  })
  /**
   * Who fulfils an order.
   *
   * 'vendor' means the shop sells and is paid through its own wallet. 'platform_buys' means the shop is not onboarded: its catalogue is listed, the platform holds
   * the money, and the rider is funded to pay the shop directly at the counter.
   */
  @Prop({ type: String, enum: ['vendor', 'platform_buys'], default: 'vendor' })
  fulfillmentMode?: 'vendor' | 'platform_buys';

  /** How a pharmacy buys: the lead time between ordering and delivery, used for reorder suggestions. */
  @Prop({ type: Number, default: 7 })
  reorderLeadDays?: number;

  pharmacyLicence?: {
    pcnPremisesLicence?: string;
    superintendentPharmacist?: string;
    superintendentRegNumber?: string;
    licenceExpiresAt?: Date;
  };

  @Prop({ type: Boolean, default: false })
  handlesColdChain?: boolean;

  @Prop({ type: Boolean, default: false })
  dispensesControlledDrugs?: boolean;

  @Prop({ type: String, enum: BusinessType, default: BusinessType.PHYSICAL_PRODUCT })
  businessType: BusinessType;

  @Prop({ type: String, enum: ServiceLocation, required: false })
  serviceLocation: ServiceLocation;

  @Prop({ type: String, required: false })
  softwareUsed: string;

  @Prop({ type: String, enum: TeamSize, required: false })
  teamSize: TeamSize;

  @Prop({ default: false })
  isInsideCampus: boolean;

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
  location: {
    type: string;
    coordinates: number[];
  };

  @Prop({ type: String, enum: VendorStatus, default: VendorStatus.APPROVED })
  status: VendorStatus;

  @Prop({ default: true })
  isOnline: boolean;

  @Prop({ default: true })
  isVisible: boolean;

  @Prop({ type: String, default: '08:00' })
  openingTime: string;

  @Prop({ type: String, default: '20:00' })
  closingTime: string;

  @Prop({
    type: [
      {
        day: { type: String }, // 'monday', 'tuesday', etc.
        open: { type: String, default: '00:00' },
        close: { type: String, default: '23:59' },
        isClosed: { type: Boolean, default: false },
      },
    ],
    default: [
      { day: 'monday', open: '00:00', close: '23:59', isClosed: false },
      { day: 'tuesday', open: '00:00', close: '23:59', isClosed: false },
      { day: 'wednesday', open: '00:00', close: '23:59', isClosed: false },
      { day: 'thursday', open: '00:00', close: '23:59', isClosed: false },
      { day: 'friday', open: '00:00', close: '23:59', isClosed: false },
      { day: 'saturday', open: '00:00', close: '23:59', isClosed: false },
      { day: 'sunday', open: '00:00', close: '23:59', isClosed: false },
    ],
  })
  businessHours: {
    day: string;
    open: string;
    close: string;
    isClosed: boolean;
    breaks?: {
      start: string;
      end: string;
      title?: string;
    }[];
  }[];



  @Prop({ default: 0 })
  rating: number;

  @Prop({ default: 0 })
  totalOrders: number;

  @Prop({ default: 0 })
  totalRatings: number;

  @Prop({ default: 0 })
  preparationTime: number; // average in minutes

  @Prop({
    type: [
      {
        name: { type: String, required: true },
        price: { type: Number, required: true, default: 0 },
        isActive: { type: Boolean, default: true },
      },
    ],
    default: [{ name: 'Standard Pack', price: 300, isActive: true }],
  })
  packs: {
    name: string;
    price: number;
    isActive: boolean;
  }[];

  @Prop({ default: 300 })
  packagingFee: number;

  @Prop({ default: 0 })
  minimumOrder: number;

  // Student Entrepreneur fields
  @Prop({ default: false })
  isStudentBusiness: boolean;

  // UI Capability Flags (Chowdeck Model vs Retail)
  @Prop({ default: false })
  requiresPrepTime: boolean;

  @Prop({ default: false })
  requiresTakeawayPack: boolean;

  @Prop()
  matricNumber: string;

  @Prop()
  university: string;

  // Campus tenancy — stamped at vendor onboarding, authoritative for the
  // vendor's orders, notifications and errand board.
  @Prop({ type: Types.ObjectId, ref: 'Institution', index: true })
  institution: Types.ObjectId;

  // Pre-order support
  @Prop({ default: false })
  preOrderOnly: boolean;

  @Prop({ default: 0 })
  preOrderLeadTime: number; // hours in advance needed

  @Prop({ type: [String], default: [] })
  preOrderDays: string[]; // days accepting pre-orders

  // Bank details for payouts
  @Prop({
    type: {
      bankName: String,
      accountNumber: String,
      accountName: String,
    },
  })
  bankDetails: {
    bankName: string;
    accountNumber: string;
    accountName: string;
  };

  @Prop({ type: [String], default: ['Default / General'] })
  accountPurposes: string[];

  /**
   * How a service provider wants to be paid for a booking.
   *
   * 'commitment' takes a deposit online now (the balance on the day), which is the
   * platform default. 'full' takes the whole booking amount online, so the provider never
   * has to collect cash in person.
   *
   * Only meaningful for service providers; product vendors ignore it.
   */
  @Prop({ type: String, enum: ['commitment', 'full'], default: 'commitment' })
  bookingPaymentMode: 'commitment' | 'full';

  // Social media
  @Prop({
    type: {
      whatsapp: String,
      instagram: String,
      twitter: String,
    },
  })
  socialMedia: {
    whatsapp: string;
    instagram: string;
    twitter: string;
  };

  @Prop({ default: false })
  isFeatured: boolean;

  @Prop({ type: [String], default: [] })
  offers: string[];

  @Prop({ type: String, required: false })
  fcmToken: string;

  @Prop({
    type: [
      {
        image: { type: String },
        title: { type: String },
        description: { type: String },
        link: { type: String },
        isActive: { type: Boolean, default: true },
        startAt: { type: Date },
        endAt: { type: Date },
        products: { type: [{ type: Types.ObjectId, ref: 'Product' }], default: [] },
      },
    ],
    default: [],
  })
  banners: {
    image: string;
    title: string;
    description: string;
    link: string;
    isActive: boolean;
    startAt?: Date;
    endAt?: Date;
    products?: Types.ObjectId[] | string[];
  }[];

  // ── Pre-Order Batch Schedule ──
  @Prop({
    type: [
      {
        windowName: String,
        deadline: Date,
        deliveryDate: Date,
        isActive: { type: Boolean, default: true },
      },
    ],
    default: [],
  })
  batchSchedule: {
    windowName: string;
    deadline: Date;
    deliveryDate: Date;
    isActive: boolean;
  }[];

  // ── Vendor-Level Prepaid Promo (e.g. "pick anything worth ₦2000") ──
  @Prop({
    type: {
      enabled: { type: Boolean, default: false },
      budgetPerOrder: { type: Number, default: 0 },    // max subtotal (inclusive of pack fee) per promo order
      maxOrders: { type: Number, default: 0 },
      discountValue: { type: Number, default: 1000 },          // total promo slots (e.g. 20)
      usedOrders: { type: Number, default: 0 },         // how many have been redeemed
      label: { type: String, default: '' },             // display name e.g. "Waris Kitchen Combo"
      description: { type: String, default: '' },       // display description e.g. "Special promo combo..."
    },
    default: { enabled: false, budgetPerOrder: 0, maxOrders: 0, usedOrders: 0, label: '', description: '' },
  })
  prepaidPromo: {
    enabled: boolean;
    budgetPerOrder: number;
    maxOrders: number;
    discountValue: number;
    usedOrders: number;
    label: string;
    description?: string;
  };

  @Prop({
    type: [
      {
        id: String,
        type: { type: String },
        props: { type: Object, default: {} },
        isVisible: { type: Boolean, default: true },
      },
    ],
    default: [],
  })
  /**
   * Look and feel, separate from page content.
   *
   * A theme changes how the shop looks — accent, corners, card weight — without touching the
   * products. Templates were content; this is the skin around the content that already exists.
   */
  @Prop({ type: Object, default: null })
  storefrontTheme?: {
    preset?: string;
    accent?: string;
    radius?: string;
    card?: string;
    density?: string;
  };

  pageBlocks: {
    id: string;
    type: string;
    props: Record<string, any>;
    isVisible: boolean;
  }[];
}

export const VendorSchema = SchemaFactory.createForClass(Vendor);
VendorSchema.index({ location: '2dsphere' });
VendorSchema.index({ category: 1 });
VendorSchema.index({ isOnline: 1, status: 1 });

