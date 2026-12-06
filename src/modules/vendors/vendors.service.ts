import { Injectable, NotFoundException, ForbiddenException, ConflictException, Logger, BadRequestException, OnApplicationBootstrap } from '@nestjs/common';
import { InjectModel } from '@nestjs/mongoose';
import { Model, Types } from 'mongoose';
import { Vendor, VendorStatus, VendorCategory, VendorType, BusinessType } from './schemas/vendor.schema';
import { RedisService } from '../redis/redis.service';
import { EmailService } from '../email/email.service';
import { User } from '../users/schemas/user.schema';
import { Order, OrderStatus } from '../orders/schemas/order.schema';
import { VendorNotification } from './schemas/vendor-notification.schema';
import { Product } from '../products/schemas/product.schema';
import { Service } from '../services/schemas/service.schema';
import { WebPushService } from './web-push.service';
import { MenuItem } from '../menu/schemas/menu-item.schema';
import { Wallet } from '../wallets/schemas/wallet.schema';
import { Appointment, AppointmentStatus } from '../appointments/schemas/appointment.schema';
import { augmentVendor, checkIsOpen } from '../../utils/vendor-helpers';
import { InstitutionResolver } from '../institutions/institution-resolver.service';

@Injectable()
export class VendorsService implements OnApplicationBootstrap {
  private readonly logger = new Logger(VendorsService.name);

  constructor(
    @InjectModel(Vendor.name) private vendorModel: Model<Vendor>,
    @InjectModel(Order.name) private orderModel: Model<Order>,
    @InjectModel(VendorNotification.name) private vendorNotificationModel: Model<VendorNotification>,
    @InjectModel(Product.name) private productModel: Model<Product>,
    @InjectModel(Service.name) private serviceModel: Model<Service>,
    @InjectModel(MenuItem.name) private menuItemModel: Model<MenuItem>,
    @InjectModel(Appointment.name) private appointmentModel: Model<Appointment>,
    @InjectModel(Wallet.name) private walletModel: Model<Wallet>,
    private redisService: RedisService,
    private emailService: EmailService,
    private webPushService: WebPushService,
    private institutionResolver: InstitutionResolver,
  ) {}

  /**
   * Campus tenancy. Returns the institution every result of a request must be
   * restricted to, or `null` when the request must not be scoped (guests and
   * legacy clients) — in which case the caller leaves its query untouched.
   */
  private async resolveInstitution(req?: any): Promise<Types.ObjectId | null> {
    if (!req) return null;
    return this.institutionResolver.resolve(req);
  }

  public augmentVendor(vendor: any) {
    return augmentVendor(vendor);
  }

  public checkIsOpen(vendor: any) {
    return checkIsOpen(vendor);
  }



  async onApplicationBootstrap() {
    await this.ensureAllVendorsHaveSubdomain();
  }


  /**
   * Is this address already a business on Erranders For Business?
   *
   * Vendors and businesses share `<slug>.erranders.org`. The routing Worker asks about
   * businesses first, so a vendor that took a business's slug would be shadowed and its
   * storefront would silently stop resolving at its own address.
   *
   * Fails OPEN when that API is unreachable — refusing every new vendor because another
   * service is down is worse than a rare collision that is visible afterwards.
   */
  private async businessSlugTaken(slug: string): Promise<boolean> {
    const base = (process.env.BUSINESS_API_URL || '').replace(/\/$/, '');
    if (!base) return false;

    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), 3000);
      const response = await fetch(`${base}/businesses/${encodeURIComponent(slug)}`, {
        signal: controller.signal,
      });
      clearTimeout(timer);
      return response.ok;
    } catch (error: any) {
      this.logger.warn(
        `Could not check whether "${slug}" is a business (${error?.message || error}); allowing the vendor subdomain.`,
      );
      return false;
    }
  }

  async generateUniqueSubdomain(storeName: string, excludeId?: string): Promise<string> {
    let baseSlug = (storeName || 'store')
      .toLowerCase()
      .trim()
      .replace(/['"]/g, '')
      .replace(/[^a-z0-9]+/g, '-')
      .replace(/^-+|-+$/g, '');

    if (!baseSlug || baseSlug.length < 3) {
      baseSlug = `store-${Math.floor(1000 + Math.random() * 9000)}`;
    }

    let candidate = baseSlug;
    let counter = 1;

    while (true) {
      const existing = await this.vendorModel.findOne({
        subdomain: candidate,
        ...(excludeId ? { _id: { $ne: new Types.ObjectId(excludeId) } } : {}),
      });

      // Two namespaces share this domain: a business of the same name would be shadowed.
      const takenByBusiness = !existing && (await this.businessSlugTaken(candidate));

      if (!existing && !takenByBusiness) {
        return candidate;
      }
      counter++;
      candidate = `${baseSlug}-${counter}`;
    }
  }

  async ensureAllVendorsHaveSubdomain() {
    try {
      const vendorsWithoutSubdomain = await this.vendorModel.find({
        $or: [
          { subdomain: { $exists: false } },
          { subdomain: null },
          { subdomain: '' },
        ],
      });

      if (vendorsWithoutSubdomain.length > 0) {
        this.logger.log(`Found ${vendorsWithoutSubdomain.length} vendors without a unique business domain. Generating...`);
        for (const vendor of vendorsWithoutSubdomain) {
          const uniqueSubdomain = await this.generateUniqueSubdomain(
            vendor.storeName || 'store',
            vendor._id.toString(),
          );
          await this.vendorModel.updateOne(
            { _id: vendor._id },
            { $set: { subdomain: uniqueSubdomain } },
          );
          this.logger.log(`Assigned unique subdomain "${uniqueSubdomain}" to vendor "${vendor.storeName}" (${vendor._id})`);
        }
        this.logger.log(`Successfully healed all vendors with unique business domains.`);
      }
    } catch (error) {
      this.logger.error('Failed to run vendor subdomain migration on bootstrap:', error);
    }
  }

  async create(ownerId: string, data: Partial<Vendor>): Promise<Vendor> {
    let subdomain = data.subdomain ? data.subdomain.toLowerCase().trim().replace(/[^a-z0-9-]/g, '') : '';
    if (!subdomain || subdomain.length < 3) {
      subdomain = await this.generateUniqueSubdomain(data.storeName || 'store');
    } else {
      const existing = await this.vendorModel.findOne({ subdomain });
      if (existing) {
        subdomain = await this.generateUniqueSubdomain(subdomain);
      }
    }

    // Two overlapping fields describe what a vendor is, and they used to disagree.
    // The signup form writes `vendorType = 'service_provider'`, which is not a valid
    // VendorType, and never sets `businessType` — so the schema defaults ('restaurant',
    // 'physical_product') won and a fumigation service was stored as a food vendor.
    // Derive both from what the vendor actually chose, and never store an invalid enum.
    const SERVICE_CATEGORIES = new Set([
      'hair_salon', 'nails', 'eyebrows_lashes', 'beauty_salon', 'medspa', 'spa_sauna',
      'waxing_salon', 'tattooing_piercing', 'tanning_studio', 'fitness_recovery',
      'physical_therapy', 'health_practice', 'pet_grooming', 'other',
    ]);

    const rawBusinessType = String((data as any).businessType || '').trim();
    const rawVendorType = String((data as any).vendorType || '').trim();
    const category = String((data as any).category || '').trim();

    const offersService =
      rawBusinessType === BusinessType.SERVICE_PROVIDER ||
      rawVendorType === 'service_provider' ||
      SERVICE_CATEGORIES.has(category);

    // The chosen category wins over a conflicting type. The form defaults businessType to
    // 'physical_product', so a fumigation service that never touched the type cards was
    // sent as a valid-but-wrong value and is why this kept happening.
    const categorySaysService = SERVICE_CATEGORIES.has(category);

    const businessType = categorySaysService
      ? BusinessType.SERVICE_PROVIDER
      : rawBusinessType === BusinessType.PHYSICAL_PRODUCT ||
          rawBusinessType === BusinessType.SERVICE_PROVIDER ||
          rawBusinessType === BusinessType.HYBRID
        ? (rawBusinessType as BusinessType)
        : offersService
          ? BusinessType.SERVICE_PROVIDER
          : BusinessType.PHYSICAL_PRODUCT;

    // A pharmacy keeps its own type; without this it was coerced into a restaurant on signup.
    const vendorType =
      rawVendorType === VendorType.MINI_MART ||
      rawVendorType === VendorType.RESTAURANT ||
      rawVendorType === VendorType.SINGLE_CATEGORY ||
      rawVendorType === VendorType.PHARMACY
        ? (rawVendorType as VendorType)
        : offersService
          ? VendorType.SINGLE_CATEGORY
          : VendorType.RESTAURANT;

    const vendor = await this.vendorModel.create({
      ...data,
      businessType,
      vendorType,
      subdomain,
      owner: new Types.ObjectId(ownerId),
    });

    // Send welcome email (non-blocking)
    try {
      const ownerDoc = await this.vendorModel.findById(vendor._id).populate('owner', 'firstName email');
      const owner = ownerDoc?.owner as any;
      if (owner?.email) {
        this.emailService.sendVendorWelcome(owner.email, owner.firstName || 'there', vendor.storeName);
      }
    } catch (e) {
      // Don't block vendor creation if email fails
    }

    return vendor;
  }

  async findAll(query: {
    category?: VendorCategory;
    isInsideCampus?: boolean;
    isStudentBusiness?: boolean;
    preOrderOnly?: boolean;
    search?: string;
    sortBy?: string;
    page?: number;
    limit?: number;
  }, req?: any): Promise<{ vendors: Vendor[]; total: number }> {
    const { category, isInsideCampus, isStudentBusiness, preOrderOnly, search, sortBy, page = 1, limit = 20 } = query;
    const filter: any = { status: VendorStatus.APPROVED, isVisible: { $ne: false } };

    /*
     * Campus tenancy: the vendor's own `institution` is authoritative — never inferred from `school`.
     *
     * A vendor onboarded through the signup wizard can arrive with the campus stored as a plain string rather than an
     * ObjectId (it is copied straight from the form payload). Comparing it against an ObjectId silently hides that store
     * from its own campus, which is why a brand new pharmacy appeared nowhere while the API returned it by search.
     */
    const institution = await this.resolveInstitution(req);
    if (institution) {
      const id = String(institution);
      const objectId = Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;
      filter.institution = objectId ? { $in: [objectId, id] } : id;
    }

    if (category) filter.category = category;
    if (isInsideCampus !== undefined) filter.isInsideCampus = isInsideCampus;
    if (isStudentBusiness !== undefined) filter.isStudentBusiness = isStudentBusiness;
    if (preOrderOnly !== undefined) filter.preOrderOnly = preOrderOnly;
    if (search) {
      const matchingProducts = await this.productModel.find({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { category: { $regex: search, $options: 'i' } },
          { description: { $regex: search, $options: 'i' } },
        ]
      }).select('vendor').lean();

      const matchingServices = await this.serviceModel.find({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { category: { $regex: search, $options: 'i' } },
          { description: { $regex: search, $options: 'i' } },
        ]
      }).select('vendor').lean();

      const matchingMenuItems = await this.menuItemModel.find({
        $or: [
          { name: { $regex: search, $options: 'i' } },
          { description: { $regex: search, $options: 'i' } },
        ]
      }).select('vendorId').lean();

      const vendorIdsFromItems = [
        ...matchingProducts.map(p => p.vendor),
        ...matchingServices.map(s => s.vendor),
        ...matchingMenuItems.map(m => m.vendorId)
      ];

      filter.$or = [
        { storeName: { $regex: search, $options: 'i' } },
        { description: { $regex: search, $options: 'i' } },
        { category: { $regex: search, $options: 'i' } },
        { tags: { $regex: search, $options: 'i' } },
        { _id: { $in: vendorIdsFromItems } }
      ];
    }

    let sortOptions: any = { rating: -1 };
    if (sortBy === 'newest') {
      sortOptions = { createdAt: -1 };
    } else if (sortBy === 'trending') {
      sortOptions = { totalOrders: -1, rating: -1 };
    } else if (sortBy === 'recommended') {
      sortOptions = { isFeatured: -1, rating: -1 };
    }

    const skip = (page - 1) * limit;
    const [vendors, total] = await Promise.all([
      this.vendorModel.find(filter).populate('owner', 'firstName lastName avatar').skip(skip).limit(limit).sort(sortOptions),
      this.vendorModel.countDocuments(filter),
    ]);
    return { 
      vendors: vendors.map(v => this.augmentVendor(v)), 
      total 
    };
  }

  async getStudentBusinesses(req?: any): Promise<Vendor[]> {
    const filter: any = { status: VendorStatus.APPROVED, isStudentBusiness: true, isVisible: { $ne: false } };
    const institution = await this.resolveInstitution(req);
    Object.assign(filter, this.campusFilter(institution));
    return this.vendorModel
      .find(filter)
      .populate('owner', 'firstName lastName avatar')
      .sort({ rating: -1 });
  }

  async getPopularVendors(req?: any): Promise<Vendor[]> {
    const filter: any = { status: VendorStatus.APPROVED, isVisible: { $ne: false } };
    const institution = await this.resolveInstitution(req);
    Object.assign(filter, this.campusFilter(institution));
    const vendors = await this.vendorModel
      .find(filter)
      .populate('owner', 'firstName lastName avatar')
      .sort({ rating: -1 })
      .limit(10);
    return vendors.map(v => this.augmentVendor(v)) as any;
  }


  /**
   * Campus filter that matches a stored string as well as an ObjectId.
   *
   * A vendor onboarded through the signup wizard can carry `institution` as a plain string. Comparing it to an ObjectId silently hid that store from its own
   * campus — which is why a pharmacy approved days ago never appeared on the landing page while its own dashboard worked.
   */
  private campusFilter(institution: any) {
    if (!institution) return {};
    const id = String(institution);
    const objectId = Types.ObjectId.isValid(id) ? new Types.ObjectId(id) : null;
    return { institution: objectId ? { $in: [objectId, id] } : id };
  }

  /** Create a store that is not onboarded: its catalogue is listed, the platform buys from it on the customer's behalf. */
  /**
   * Food stores have two catalogues: `products` for the storefront and cart, `menuitems` for the admin menu manager. A hosted store has no dashboard, so this keeps the
   * second one in step with the first — otherwise a store that looks stocked to students looks empty to the admin who just created it.
   */
  private async mirrorHostedMenu(vendorId: any): Promise<void> {
    const db = this.vendorModel.db as any;
    const vendor = await this.vendorModel.findById(vendorId).select('category vendorType').lean().exec();
    const kind = String((vendor as any)?.category || (vendor as any)?.vendorType || '').toLowerCase();
    if (!['food', 'restaurant', 'eatery', 'drinks'].includes(kind)) return;

    const products = await db.collection('products').find({ vendor: vendorId }).toArray();
    await db.collection('menuitems').deleteMany({ vendorId });
    if (!products.length) return;

    // One menu category per group the admin used: Extras, Shawarma, Drinks.
    const groups = [...new Set(products.map((p: any) => String(p.group || p.category || 'Menu')))] as string[];
    const categoryIds: Record<string, any> = {};
    for (const group of groups) {
      let category = await db.collection('menucategories').findOne({ vendorId, name: group });
      if (!category) {
        const created = await db.collection('menucategories').insertOne({ name: group, vendorId, sortOrder: groups.indexOf(group), isActive: true, createdAt: new Date(), updatedAt: new Date() });
        category = { _id: created.insertedId };
      }
      categoryIds[group] = category._id;
    }

    await db.collection('menuitems').insertMany(products.map((p: any) => ({
      name: p.name,
      description: p.description || '',
      categoryId: categoryIds[String(p.group || p.category || 'Menu')],
      vendorId,
      pricePerPortion: Number(p.price) || 0,
      portionUnit: 'plate',
      image: p.image || '',
      trackStock: false,
      stockQuantity: 0,
      isAvailable: p.isAvailable !== false,
      isPrepaidByPlatform: false,
      isPackagingFeeIncluded: false,
      createdAt: new Date(),
      updatedAt: new Date(),
    })));
  }

  async createHostedStore(adminUserId: string, body: any) {
    const name = String(body?.name || '').trim();
    if (!name) throw new BadRequestException('Store name is required');
    const slug = name.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 40);
    const existing = await this.vendorModel.findOne({ subdomain: slug }).lean().exec();
    const subdomain = existing ? `${slug}-${Date.now().toString(36).slice(-4)}` : slug;

    const vendor: any = await this.vendorModel.create({
      storeName: name,
      subdomain,
      description: body?.description || '',
      category: body?.category || 'food',
      vendorType: body?.category || 'food',
      businessType: 'food',
      address: body?.address || '',
      logo: body?.logo || '',
      banner: body?.banner || '',
      owner: adminUserId,
      isVerified: true,
      // A hosted store must be born visible: approved, online and attached to a campus, or the directory will hide it.
      status: 'approved',
      isOnline: true,
      institution: body?.institution || new Types.ObjectId('6ad26b70fda36e944287748c'),
      fulfillmentMode: 'platform_buys',
      isActive: true,
      packs: body?.packs || [],
    });

    const items = Array.isArray(body?.items) ? body.items : [];
    const docs = items
      .filter((i: any) => String(i?.name || '').trim())
      .map((i: any) => ({
        vendor: vendor._id,
        name: String(i.name).trim(),
        description: String(i.description || ''),
        price: Math.max(0, Number(i.price) || 0),
        category: String(i.group || body?.category || 'food'),
        group: String(i.group || ''),
        isAvailable: i.available !== false,
        trackStock: false,
        stockQuantity: 0,
        unit: 'pack',
        image: i.image || '',
        createdAt: new Date(),
        updatedAt: new Date(),
      }));
    if (docs.length) await (this.vendorModel.db as any).collection('products').insertMany(docs);
    await this.mirrorHostedMenu(vendor._id);

    return { ok: true, store: { _id: vendor._id, name, subdomain }, items: docs.length };
  }

  /** Change the store's own presentation: name, description, logo and cover image. */
  async updateHostedStore(storeId: string, body: any) {
    const update: any = {};
    if (body?.name !== undefined) update.storeName = String(body.name).trim();
    if (body?.description !== undefined) update.description = String(body.description);
    if (body?.category !== undefined) update.category = String(body.category);
    if (body?.address !== undefined) update.address = String(body.address);
    if (body?.businessType !== undefined) update.businessType = String(body.businessType);
    if (body?.logo !== undefined) update.logo = String(body.logo);
    if (body?.banner !== undefined) update.banner = String(body.banner);
    update.updatedAt = new Date();

    const vendor = await this.vendorModel.findByIdAndUpdate(storeId, { $set: update }, { new: true }).lean().exec();
    if (!vendor) throw new NotFoundException('Store not found');
    return { ok: true, store: { _id: (vendor as any)._id, name: (vendor as any).storeName, logo: (vendor as any).logo, banner: (vendor as any).banner } };
  }

  async hostedStoreItems(storeId: string) {
    const items = await (this.vendorModel.db as any).collection('products')
      .find({ vendor: new Types.ObjectId(storeId) }).project({ name: 1, price: 1, isAvailable: 1, image: 1, description: 1, group: 1, category: 1 }).toArray();
    return items.map((i: any) => ({ name: i.name, price: Number(i.price) || 0, available: i.isAvailable !== false, image: i.image || '', description: i.description || '', group: i.group || i.category || '' }));
  }

  /** Replace a hosted store's catalogue: prices and availability first, then anything absent from the list. */
  async updateHostedStoreItems(storeId: string, items: any[]) {
    const clean = (Array.isArray(items) ? items : [])
      .filter((i: any) => String(i?.name || '').trim())
      .map((i: any) => ({ name: String(i.name).trim(), price: Math.max(0, Number(i.price) || 0), available: i.available !== false, image: String(i.image || ''), description: String(i.description || ''), group: String(i.group || '') }));

    const db = this.vendorModel.db as any;
    const vendorId = new Types.ObjectId(storeId);
    const existing = await db.collection('products').find({ vendor: vendorId }).project({ name: 1 }).toArray();
    const keep = new Set(clean.map((i) => i.name));

    await db.collection('products').deleteMany({ vendor: vendorId, name: { $nin: [...keep] } });

    for (const item of clean) {
      const found = existing.find((e: any) => e.name === item.name);
      if (found) {
        await db.collection('products').updateOne({ _id: found._id }, { $set: { price: item.price, isAvailable: item.available, image: item.image, description: item.description, group: item.group, category: item.group || 'food', updatedAt: new Date() } });
      } else {
        await db.collection('products').insertOne({
          vendor: vendorId, name: item.name, price: item.price, category: item.group || 'food', group: item.group,
          isAvailable: item.available, trackStock: false, stockQuantity: 0, unit: 'pack', image: item.image, description: item.description,
          createdAt: new Date(), updatedAt: new Date(),
        });
      }
    }
    await this.mirrorHostedMenu(vendorId);
    return { ok: true, items: clean.length };
  }

  async listHostedStores() {
    // No select and no pipeline that can fail as a unit: the store documents are the answer, counts are optional.
    const stores = await this.vendorModel.find({ fulfillmentMode: 'platform_buys' }).lean().exec();
    if (!stores.length) {
      /*
       * Self-reporting instead of a silent empty array. If the query finds nothing, say what this API's own database contains, so a wrong connection string or an unset flag is
       * visible in one response rather than guessed at.
       */
      const totalVendors = await this.vendorModel.countDocuments().catch(() => -1);
      const sample = await this.vendorModel.find({}).select('storeName subdomain fulfillmentMode').limit(25).lean().exec().catch(() => []);
      return [{
        diagnostic: true,
        totalVendors,
        modes: [...new Set(sample.map((v: any) => String(v.fulfillmentMode || 'missing')))],
        stores: sample.map((v: any) => `${v.storeName} | ${v.subdomain} | ${v.fulfillmentMode || 'no-mode'}`),
      }] as any;
    }

    const ids = stores.map((s: any) => s._id);
    let counts: any[] = [];
    try {
      counts = await (this.vendorModel.db as any).collection('products').aggregate([
        { $match: { vendor: { $in: ids } } },
        { $group: { _id: '$vendor', count: { $sum: 1 } } },
      ]).toArray();
    } catch (error: any) {
      console.error('hosted store item counts failed:', error?.message || error);
    }

    const map: any = {};
    (counts || []).forEach((c: any) => { map[String(c._id)] = c.count; });

    return stores.map((s: any) => ({
      _id: s._id,
      storeName: s.storeName,
      subdomain: s.subdomain,
      address: s.address || '',
      category: s.category || '',
      logo: s.logo || '',
      banner: s.banner || '',
      isActive: s.isActive,
      itemCount: map[String(s._id)] || 0,
    }));
  }

  async findById(id: string, req?: any): Promise<Vendor> {
    const vendor = await this.vendorModel
      .findById(id)
      .populate('owner', 'firstName lastName avatar phone');
    if (!vendor) throw new NotFoundException('Vendor not found');

    return this.augmentVendor(vendor) as any;
  }

  async findByIds(ids: string[], req?: any): Promise<Vendor[]> {
    const validIds = ids.filter(id => Types.ObjectId.isValid(id));
    if (validIds.length === 0) return [];

    const filter: any = { _id: { $in: validIds.map(id => new Types.ObjectId(id)) } };
    const institution = await this.resolveInstitution(req);
    Object.assign(filter, this.campusFilter(institution));

    const vendors = await this.vendorModel
      .find(filter)
      .populate('owner', 'firstName lastName avatar phone');

    return vendors.map(v => this.augmentVendor(v)) as any;
  }

  /** True when the vendor is stamped with the given campus. */
  private belongsToInstitution(vendor: any, institution: Types.ObjectId): boolean {
    const vendorInstitution = vendor?.institution;
    if (!vendorInstitution) return false;
    return String(vendorInstitution) === String(institution);
  }

  /**
   * Cheap tenancy check reused by the products/services modules, which inherit
   * their institution from the owning vendor. `null` means "do not scope".
   */
  async isInInstitution(vendorId: string, institution: Types.ObjectId | null): Promise<boolean> {
    if (!institution) return true;
    if (!Types.ObjectId.isValid(vendorId)) return false;
    const vendor = await this.vendorModel.findById(vendorId).select('institution').lean();
    return !!vendor && this.belongsToInstitution(vendor, institution);
  }

  async toggleVendorOnlineStatus(vendorId: string, isOnline: boolean) {
    const vendor = await this.vendorModel.findByIdAndUpdate(vendorId, { isOnline }, { new: true });
    // Clear cache
    await this.redisService.del('all_approved_vendors');
    return vendor;
  }

  async addNotificationRequest(vendorId: string, email: string, pushSubscription?: any) {
    const vendor = await this.vendorModel.findById(vendorId);
    if (!vendor) throw new NotFoundException('Vendor not found');

    let existing = await this.vendorNotificationModel.findOne({ vendorId, email, isNotified: false });
    if (existing) {
      if (pushSubscription && !existing.pushSubscription) {
        existing.pushSubscription = pushSubscription;
        await existing.save();
        return { message: 'Push notifications enabled for this vendor.' };
      }
      return { message: 'You are already on the notification list for this vendor.' };
    }

    await this.vendorNotificationModel.create({ vendorId, email, pushSubscription });
    return { message: 'We will notify you when this vendor comes online.' };
  }

  async findByOwner(ownerId: string): Promise<Vendor> {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) });
    if (!vendor) throw new NotFoundException('Vendor not found');
    return vendor;
  }

  async findBySubdomain(subdomain: string, req?: any): Promise<Vendor> {
    const vendor = await this.vendorModel
      .findOne({ subdomain: subdomain.toLowerCase().trim() })
      .populate('owner', 'firstName lastName avatar phone');
    if (!vendor) throw new NotFoundException('Vendor not found for this subdomain');

    return this.augmentVendor(vendor) as any;
  }

  async checkSubdomainAvailability(subdomain: string): Promise<{ available: boolean; subdomain: string }> {
    const cleaned = subdomain.toLowerCase().trim().replace(/[^a-z0-9-]/g, '');
    if (!cleaned || cleaned.length < 3) {
      return { available: false, subdomain: cleaned };
    }
    const existing = await this.vendorModel.findOne({ subdomain: cleaned });
    return { available: !existing, subdomain: cleaned };
  }

  async update(id: string, ownerId: string, data: Partial<Vendor>): Promise<Vendor> {
    const vendor = await this.vendorModel.findById(id);
    if (!vendor) throw new NotFoundException('Vendor not found');
    
    // Safely extract the hex strings regardless of population status
    const vOwnerId = ((vendor.owner as any)?._id || vendor.owner).toString();
    const reqOwnerId = ((ownerId as any)?._id || ownerId).toString();

    if (vOwnerId !== reqOwnerId) {
      throw new ForbiddenException('You do not have permission to modify this vendor');
    }

    if (data.subdomain !== undefined) {
      let cleanSubdomain = data.subdomain ? data.subdomain.toLowerCase().trim().replace(/[^a-z0-9-]/g, '') : '';
      if (!cleanSubdomain || cleanSubdomain.length < 3) {
        cleanSubdomain = await this.generateUniqueSubdomain(data.storeName || vendor.storeName || 'store', vendor._id.toString());
      } else {
        const existing = await this.vendorModel.findOne({
          subdomain: cleanSubdomain,
          _id: { $ne: vendor._id },
        });
        if (existing) {
          throw new ConflictException('This business domain is already taken. Please choose another.');
        }
      }
      data.subdomain = cleanSubdomain;
    } else if (!vendor.subdomain) {
      data.subdomain = await this.generateUniqueSubdomain(data.storeName || vendor.storeName || 'store', vendor._id.toString());
    }

    // Remove immutable fields to prevent 500 errors on save
    delete (data as any)._id;
    delete (data as any).__v;
    delete (data as any).createdAt;
    delete (data as any).updatedAt;
    delete data.owner;

    // The update runs with runValidators off, so the enum is not enforced by mongoose.
    // A provider choosing how they get paid is a money decision — accept only the two
    // known modes rather than storing whatever arrives.
    if ((data as any).bookingPaymentMode !== undefined) {
      const mode = String((data as any).bookingPaymentMode);
      if (mode !== 'commitment' && mode !== 'full') {
        throw new BadRequestException('bookingPaymentMode must be either commitment or full');
      }
      (data as any).bookingPaymentMode = mode;
    }

    /*
     * A pharmacy is a regulated store, not a shop with a different label.
     *
     * It cannot be listed without its PCN premises licence and a named superintendent pharmacist, and a change to either
     * puts it back in the approval queue so a human checks the new paperwork before it sells again.
     */
    const requestedType = String((data as any).category || (data as any).vendorType || '').toLowerCase();
    const isPharmacy = requestedType === 'pharmacy'
      || String(vendor.category || '').toLowerCase() === 'pharmacy'
      || String(vendor.vendorType || '').toLowerCase() === 'pharmacy';

    if (isPharmacy) {
      const licence = (data as any).pharmacyLicence ?? (vendor as any).pharmacyLicence ?? {};
      const licenceNumber = String(licence.pcnPremisesLicence || '').trim();
      const superintendent = String(licence.superintendentPharmacist || '').trim();

      if (!licenceNumber || !superintendent) {
        throw new BadRequestException(
          'A pharmacy needs its PCN premises licence number and superintendent pharmacist before it can be listed.',
        );
      }

      (data as any).category = 'pharmacy';
      (data as any).vendorType = 'pharmacy';
      (data as any).businessType = 'physical_product';

      const previous = (vendor as any).pharmacyLicence || {};
      const licenceChanged =
        String(previous.pcnPremisesLicence || '') !== licenceNumber ||
        String(previous.superintendentPharmacist || '') !== superintendent;
      const wasPharmacy = String(vendor.category || '').toLowerCase() === 'pharmacy';

      if (!wasPharmacy || (licenceChanged && vendor.status === 'approved')) {
        (data as any).status = 'pending';
      }
    }

    // Store the campus as an ObjectId even when the form posts it as a string.
    if ((data as any).institution && Types.ObjectId.isValid(String((data as any).institution))) {
      (data as any).institution = new Types.ObjectId(String((data as any).institution));
    }

    await this.vendorModel.updateOne({ _id: vendor._id }, { $set: data }, { runValidators: false });
    
    // Fetch updated vendor to return
    const updatedVendor = await this.vendorModel.findById(vendor._id);
    return augmentVendor(updatedVendor);
  }

  async adminUpdate(id: string, data: Partial<Vendor>): Promise<Vendor> {
    const vendor = await this.vendorModel.findById(id);
    if (!vendor) throw new NotFoundException('Vendor not found');
    
    if (data.subdomain !== undefined) {
      let cleanSubdomain = data.subdomain ? data.subdomain.toLowerCase().trim().replace(/[^a-z0-9-]/g, '') : '';
      if (!cleanSubdomain || cleanSubdomain.length < 3) {
        cleanSubdomain = await this.generateUniqueSubdomain(data.storeName || vendor.storeName || 'store', vendor._id.toString());
      } else {
        const existing = await this.vendorModel.findOne({
          subdomain: cleanSubdomain,
          _id: { $ne: vendor._id },
        });
        if (existing) {
          throw new ConflictException('This business domain is already taken. Please choose another.');
        }
      }
      data.subdomain = cleanSubdomain;
    } else if (!vendor.subdomain) {
      data.subdomain = await this.generateUniqueSubdomain(data.storeName || vendor.storeName || 'store', vendor._id.toString());
    }

    vendor.set(data);
    try {
      await vendor.save();
    } catch (error) {
      console.error('Error updating vendor in adminUpdate:', error);
      throw new BadRequestException(error.message || 'Validation failed');
    }
    return vendor;
  }

  async updateFcmToken(ownerId: string, fcmToken: string): Promise<Vendor> {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) });
    if (!vendor) throw new NotFoundException('Vendor not found');
    
    vendor.fcmToken = fcmToken;
    await vendor.save();
    return vendor;
  }

  async toggleOnline(id: string, user: User): Promise<Vendor> {
    const vendor = await this.vendorModel.findById(id);
    if (!vendor) throw new NotFoundException('Vendor not found');
    
    if (!user) {
      throw new ForbiddenException('User is required to toggle online status');
    }
    
    const vOwnerId = ((vendor.owner as any)?._id || vendor.owner).toString();
    const reqOwnerId = ((user as any)?._id || user).toString();

    if (vOwnerId !== reqOwnerId && (user.role as string) !== 'admin') {
      throw new ForbiddenException('You do not have permission to modify this vendor');
    }

    vendor.isOnline = !vendor.isOnline;
    await this.vendorModel.updateOne({ _id: vendor._id }, { $set: { isOnline: vendor.isOnline } }, { runValidators: false });

    // Cache vendor status in Redis for fast lookups
    await this.redisService.set(
      `vendor:status:${id}`,
      vendor.isOnline ? 'online' : 'offline',
      300,
    );
    return augmentVendor(vendor);
  }

  async getVendorStats(ownerId: string) {
    const vendor = await this.vendorModel.findOne({ owner: new Types.ObjectId(ownerId) });
    if (!vendor) throw new NotFoundException('Vendor not found');

    const orders = await this.orderModel.find({ vendor: vendor._id });
    const appointments = await this.appointmentModel.find({ vendor: vendor._id });
    const wallet = await this.walletModel.findOne({ owner: new Types.ObjectId(ownerId) });
    
    const deliveredOrders = orders.filter(o => o.status === OrderStatus.DELIVERED);
    const completedAppointments = appointments.filter(a => a.status === AppointmentStatus.COMPLETED);

    const totalSales = wallet ? wallet.totalEarned : 0;
    
    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const tomorrow = new Date(today);
    tomorrow.setDate(tomorrow.getDate() + 1);

    const todayOrders = orders.filter(o => {
      const d = new Date((o as any).createdAt);
      return d >= today && d < tomorrow;
    });

    const todayAppointments = appointments.filter(a => {
      const d = new Date(a.scheduledDate);
      return d >= today && d < tomorrow;
    });

    const todaySales = wallet ? wallet.balance : 0;

    const activeOrdersCount = orders.filter(o => 
      [OrderStatus.PENDING, OrderStatus.CONFIRMED, OrderStatus.PREPARING, OrderStatus.READY_FOR_PICKUP].includes(o.status)
    ).length;

    const activeAppointmentsCount = appointments.filter(a =>
      [AppointmentStatus.PENDING, AppointmentStatus.CONFIRMED].includes(a.status)
    ).length;

    return {
      totalSales,
      todaySales,
      totalOrders: orders.length + appointments.length,
      todayOrders: todayOrders.length + todayAppointments.length,
      activeOrders: activeOrdersCount + activeAppointmentsCount,
      rating: vendor.rating || 5.0,
      reviewsCount: vendor.totalRatings || 0
    };
  }

  async getOnlineVendors(req?: any): Promise<Vendor[]> {
    const filter: any = { status: VendorStatus.APPROVED, isOnline: true, isVisible: { $ne: false } };
    const institution = await this.resolveInstitution(req);
    Object.assign(filter, this.campusFilter(institution));
    const vendors = await this.vendorModel
      .find(filter)
      .populate('owner', 'firstName lastName avatar')
      .sort({ rating: -1 });
    
    return vendors.map(v => this.augmentVendor(v)) as any;
  }

  async getNearbyVendors(
    lng: number,
    lat: number,
    maxDistance = 5000,
    req?: any,
  ): Promise<Vendor[]> {
    const filter: any = {
      status: VendorStatus.APPROVED,
      isOnline: true,
      isVisible: { $ne: false },
      location: {
        $near: {
          $geometry: { type: 'Point', coordinates: [lng, lat] },
          $maxDistance: maxDistance,
        },
      },
    };
    const institution = await this.resolveInstitution(req);
    Object.assign(filter, this.campusFilter(institution));
    return this.vendorModel.find(filter).populate('owner', 'firstName lastName avatar');
  }

  async getVendorStatus(id: string, req?: any): Promise<string> {
    const institution = await this.resolveInstitution(req);

    // Unscoped requests keep the original cache-first behaviour, byte for byte.
    if (!institution) {
      const cached = await this.redisService.get(`vendor:status:${id}`);
      if (cached) return cached;

      const vendor = await this.vendorModel.findById(id);
      if (!vendor) throw new NotFoundException('Vendor not found');

      const status = vendor.isOnline ? 'online' : 'offline';
      await this.redisService.set(`vendor:status:${id}`, status, 300);
      return status;
    }

    // Scoped requests must prove tenancy before the shared cache is consulted.
    const vendor = await this.vendorModel.findById(id);
    if (!vendor || !this.belongsToInstitution(vendor, institution)) {
      throw new NotFoundException('Vendor not found');
    }

    const cached = await this.redisService.get(`vendor:status:${id}`);
    if (cached) return cached;

    const status = vendor.isOnline ? 'online' : 'offline';
    await this.redisService.set(`vendor:status:${id}`, status, 300);
    return status;
  }

  async getCategories(req?: any): Promise<string[]> {
    const filter: any = { status: VendorStatus.APPROVED };
    const institution = await this.resolveInstitution(req);
    Object.assign(filter, this.campusFilter(institution));

    const categories = await this.vendorModel.distinct('category', filter).exec();
    const predefined = Object.values(VendorCategory);
    
    // Combine predefined and dynamic, remove empties, make unique
    const allCategories = [...new Set([...predefined, ...categories])];
    return allCategories.filter(c => c && c.trim() !== '');
  }

  async approveVendor(id: string): Promise<Vendor> {
    const vendor = await this.vendorModel.findByIdAndUpdate(
      id,
      { status: VendorStatus.APPROVED },
      { new: true },
    );
    if (!vendor) throw new NotFoundException('Vendor not found');
    return vendor;
  }

  async suspendVendor(id: string): Promise<Vendor> {
    const vendor = await this.vendorModel.findByIdAndUpdate(
      id,
      { status: VendorStatus.SUSPENDED, isOnline: false },
      { new: true },
    );
    if (!vendor) throw new NotFoundException('Vendor not found');
    return vendor;
  }

  async getVendorReviews(vendorId: string, page: number = 1, limit: number = 10, req?: any) {
    const skip = (page - 1) * limit;

    // Reviews are vendor-scoped data: a campus-scoped caller must not be able to
    // read another campus's vendor reviews.
    const institution = await this.resolveInstitution(req);
    if (institution) {
      const vendor = Types.ObjectId.isValid(vendorId)
        ? await this.vendorModel.findById(vendorId).select('institution')
        : null;
      if (!vendor || !this.belongsToInstitution(vendor, institution)) {
        return { reviews: [], total: 0, page, pages: 0 };
      }
    }

    // Find all orders for this vendor that have a vendorReview
    const filter = {
      vendor: new Types.ObjectId(vendorId),
      vendorReview: { $exists: true, $ne: '' }
    };

    const rawReviews = await this.orderModel
      .find(filter)
      .select('vendorRating vendorReview customer createdAt')
      .populate('customer', 'firstName lastName')
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(limit)
      .lean();

    const reviews = rawReviews.map(r => ({
      _id: r._id,
      rating: r.vendorRating,
      comment: r.vendorReview,
      createdAt: r.createdAt,
      user: {
        name: r.customer ? `${(r.customer as any).firstName || ''} ${(r.customer as any).lastName || ''}`.trim() : 'Anonymous'
      }
    }));

    const total = await this.orderModel.countDocuments(filter);

    return {
      reviews,
      total,
      page,
      pages: Math.ceil(total / limit)
    };
  }
}
