import { Prop, Schema, SchemaFactory } from '@nestjs/mongoose';
import { Document, Types, Schema as MongooseSchema } from 'mongoose';

@Schema({ timestamps: true })
export class Product extends Document {
  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'Vendor', required: true })
  vendor: Types.ObjectId;

  @Prop({ type: MongooseSchema.Types.ObjectId, ref: 'GlobalProduct', required: false })
  globalProductId?: Types.ObjectId;

  @Prop({ required: true })
  name: string;

  @Prop()
  description: string;

  @Prop({ required: true })
  price: number;

  @Prop()
  discountPrice: number;

  @Prop()
  discountPercentage: number;

  @Prop()
  image: string;

  @Prop({ type: [String], default: [] })
  images: string[];

  @Prop({ type: [String], default: [] })
  videos: string[];

  @Prop()
  category: string;

  @Prop({ type: [String], default: [] })
  tags: string[];

  @Prop({ default: true })
  isAvailable: boolean;

  /**
   * Pharmacy fields.
   *
   * A medicine is not a sandwich. These four flags are what stop the app selling a
   * prescription-only drug to someone with no prescription, an expired batch, or an
   * age-restricted item to a minor.
   */
  @Prop({ type: Boolean, default: false })
  requiresPrescription?: boolean;

  @Prop({ type: String, enum: ['otc', 'pom', 'controlled'], default: 'otc' })
  prescriptionType?: 'otc' | 'pom' | 'controlled';

  @Prop({ type: Date, default: null })
  expiryDate?: Date;

  @Prop({ type: String, default: '' })
  nafdacNumber?: string;

  /** When the expiry watchdog last warned about this item. */
  @Prop({ type: Date, default: null })
  expiryNotifiedAt?: Date;

  /** Needs 2-8C handling. Standard insulated food bags are not cold chain. */
  @Prop({ type: Boolean, default: false })
  isColdChain?: boolean;

  /** Alcohol-based syrups, some cough preparations, anything age-gated. */
  @Prop({ type: Number, default: null })
  minimumAge?: number | null;

  /**
   * Buy it quietly.
   *
   * Emergency contraception, PEP, STI tests, mental-health medicines — things a student will not order if the notification, the rider or
   * a shared WhatsApp says what it is. Orders containing one of these are summarised without item names end to end.
   */
  @Prop({ type: Boolean, default: false })
  isSensitive?: boolean;

  /**
   * What one unit of this product is, and whether it may be broken.
   *
   * A pharmacy sells a pack of 20 tablets, or 5 tablets from it. A sachet of ORS is a unit; a bottle of syrup is a unit. Without these
   * three fields the only thing the app could sell was a sealed pack, which is not how anyone buys paracetamol at a counter.
   */
  @Prop({ type: String, enum: ['pack', 'sachet', 'strip', 'tablet', 'capsule', 'bottle', 'vial', 'tube', 'piece'], default: 'pack' })
  saleUnit?: string;

  /** How many loose units one pack contains. 1 means the pack is indivisible. */
  @Prop({ type: Number, default: 1 })
  unitsPerPack?: number;

  @Prop({ type: Boolean, default: false })
  allowLooseSale?: boolean;

  /** Price of one loose tablet/capsule/sachet. 0 means derive from the pack price. */
  @Prop({ type: Number, default: 0 })
  looseUnitPrice?: number;

  /** The loose unit's name, e.g. 'tablet'. Defaults from saleUnit. */
  @Prop({ type: String, default: '' })
  looseUnitLabel?: string;

  /** The smallest loose sale the pharmacy will count out. One tablet is often not worth the counter's time. */
  @Prop({ type: Number, default: 1 })
  minLooseQty?: number;

  /**
   * Stock in base units — tablets, capsules, sachets — not packs.
   *
   * A pack of 20 is 20 units. Selling five tablets leaves fifteen, which is what a real shelf does. `stockQuantity` remains for products sold
   * only in sealed packs and for legacy rows; when `stockUnits` is set it is authoritative.
   */
  @Prop({ type: Number, default: null })
  stockUnits?: number | null;

  /**
   * Warn the pharmacy when the shelf drops to this many units.
   *
   * A stockout on a fast mover is invisible until a student asks for it. 0 disables the alert for a product that is not worth watching.
   */
  @Prop({ type: Number, default: 0 })
  lowStockThreshold?: number;

  @Prop({ type: Date, default: null })
  lowStockNotifiedAt?: Date | null;

  /** How many packs have been broken open, for the pharmacist's own count. */
  @Prop({ type: Number, default: 0 })
  packsOpened?: number;

  /**
   * Strengths or sizes of the same medicine, each with its own price and stock.
   *
   * Amoxicillin 250mg and 500mg are not two products a pharmacist thinks about separately; they are one line on the shelf with two boxes. Giving each variant
   * its own price and its own base-unit stock is what makes a selector safe — a dropdown that changed the label but not the price or the count would be worse
   * than separate listings.
   */
  @Prop({
    type: [
      {
        label: { type: String, required: true },
        price: { type: Number, required: true },
        stockUnits: { type: Number, default: null },
        isActive: { type: Boolean, default: true },
      },
    ],
    default: [],
  })
  variants?: Array<{ label: string; price: number; stockUnits?: number | null; isActive?: boolean }>;

  @Prop({ default: false })
  isFeatured: boolean;

  @Prop({ default: false })
  isPinned: boolean;

  @Prop({ default: 0 })
  orderCount: number;

  @Prop({ default: 0 })
  preparationTime: number; // minutes

  // ── Serving & Portion Details ──
  @Prop()
  servingSize: string; // e.g. "1 plate", "1 wrap", "500ml"

  @Prop()
  portionInfo: string; // e.g. "Feeds 1 person", "Family size"

  @Prop()
  calories: string; // e.g. "450 kcal"

  @Prop({ type: [String], default: [] })
  allergens: string[]; // e.g. ["Gluten", "Dairy", "Nuts"]

  // ── Stock / Inventory ──
  @Prop({ default: -1 })
  stockQuantity: number; // -1 = unlimited

  @Prop({ default: 1 })
  minOrderQty: number;

  @Prop({ default: 10 })
  maxOrderQty: number;

  // ── Modifiers (e.g. Choose Protein, usually required) ──
  @Prop({
    type: [
      {
        name: { type: String },
        minSelection: { type: Number, default: 0 },
        maxSelection: { type: Number, default: 1 },
        items: [
          {
            name: { type: String },
            price: { type: Number, default: 0 },
          },
        ],
      },
    ],
    default: [],
  })
  modifiers: {
    name: string;
    minSelection: number;
    maxSelection: number;
    items: { name: string; price: number }[];
  }[];

  // ── Add-Ons (e.g. Extra Sauces, usually optional) ──
  @Prop({
    type: [
      {
        name: { type: String },
        minSelection: { type: Number, default: 0 },
        maxSelection: { type: Number, default: 10 },
        items: [
          {
            name: { type: String },
            price: { type: Number, default: 0 },
          },
        ],
      },
    ],
    default: [],
  })
  addOns: {
    name: string;
    minSelection: number;
    maxSelection: number;
    items: { name: string; price: number }[];
  }[];

  // ── Chowdeck-style: Inventory Tracking ──
  @Prop({ default: false })
  trackStock: boolean;

  @Prop()
  costPrice: number; // Cost price for profit calculation

  @Prop()
  sku: string; // SKU for internal tracking

  // ── Variations (e.g. Glass vs Bottle of same item) ──
  @Prop({
    type: [
      {
        name: { type: String },
        costPrice: { type: Number, default: 0 },
        price: { type: Number, default: 0 },
        sku: { type: String },
        stock: { type: Number, default: 0 },
      },
    ],
    default: [],
  })
  variations: {
    name: string;
    costPrice: number;
    price: number;
    sku: string;
    stock: number;
  }[];

  // ── Packs (packaging type for delivery) ──
  @Prop({ type: [String], default: [] })
  packs: string[];

  @Prop({ default: false })
  isPackagingFeeIncluded: boolean;

  // ── Advanced Quantity Constraints ──
  @Prop()
  maxQuantity: number;

  @Prop()
  maxQuantityAsSide: number;

  @Prop()
  volumePerPortion: string; // e.g. "1kg"

  @Prop({ default: 0 })
  totalOrders: number;

  @Prop({ default: 0 })
  rating: number;

  // ── Pre-Order Support ──
  @Prop({ default: false })
  isPreOrder: boolean;

  @Prop()
  preOrderDeadline: Date;

  @Prop()
  availableDate: Date;

  @Prop()
  preOrderNote: string; // e.g. "Order by Friday 5pm for Saturday delivery"
}

export const ProductSchema = SchemaFactory.createForClass(Product);
ProductSchema.index({ vendor: 1 });
ProductSchema.index({ category: 1 });
ProductSchema.index({ name: 'text', description: 'text' });
