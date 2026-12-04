/**
 * Onboards the first real pharmacy client and gives them a dispensable catalogue.
 *
 * The platform had one pharmacy vendor: a demo holding snack SKUs, so a student who searched for a drug found nothing.
 * This script creates the pharmacy as an approved vendor on the CMUL campus, creates the owner account if needed, and
 * upserts a starter catalogue of everyday medicines with the right prescription flags.
 *
 * Run:  npx ts-node scripts/onboard-bernados-pharmacy.ts
 * Env:  PHARMACY_EMAIL, PHARMACY_PASSWORD, PHARMACY_PHONE, PHARMACY_NAME, CAMPUS_ID, DRY_RUN
 */
import * as mongoose from 'mongoose';
import * as bcrypt from 'bcryptjs';
import * as dotenv from 'dotenv';
import * as path from 'path';
import * as crypto from 'crypto';

dotenv.config({ path: path.resolve(__dirname, '../.env') });

const URI = process.env.MONGODB_URI!;
const DRY_RUN = process.env.DRY_RUN === 'true';

const EMAIL = (process.env.PHARMACY_EMAIL || 'bernados.pharmacy@erranders.org').toLowerCase();
const PHONE = process.env.PHARMACY_PHONE || '2348170307823';
const STORE = process.env.PHARMACY_NAME || 'Bernados Pharmacy';
const CAMPUS_ID = process.env.CAMPUS_ID || '6ad26b70fda36e944287748c'; // CMUL
const PASSWORD = process.env.PHARMACY_PASSWORD || crypto.randomBytes(6).toString('base64url');

const ADDRESS = '17b Ominirin Johnson St, off Ogunlade St, Idi-Araba, Lagos';

type Med = { name: string; price: number; rx: 'otc' | 'pom' | 'controlled'; category?: string; cold?: boolean };

const CATALOGUE: Med[] = [
  { name: 'Paracetamol 500mg (20 tablets)', price: 500, rx: 'otc' },
  { name: 'Panadol Extra (12 tablets)', price: 1500, rx: 'otc' },
  { name: 'Ibuprofen 400mg (10 tablets)', price: 700, rx: 'otc' },
  { name: 'Flagyl 400mg (10 tablets)', price: 1500, rx: 'pom' },
  { name: 'Amoxicillin 500mg (10 capsules)', price: 2500, rx: 'pom' },
  { name: 'Ciprofloxacin 500mg (10 tablets)', price: 3000, rx: 'pom' },
  { name: 'Artemether/Lumefantrine (6 tablets)', price: 4500, rx: 'pom' },
  { name: 'Vitamin C 1000mg (10 tablets)', price: 1500, rx: 'otc' },
  { name: 'Multivitamin syrup 200ml', price: 2500, rx: 'otc' },
  { name: 'Oral rehydration salts (5 sachets)', price: 500, rx: 'otc' },
  { name: 'Zinc + ORS kit', price: 1200, rx: 'otc' },
  { name: 'Folic acid 5mg (30 tablets)', price: 800, rx: 'otc' },
  { name: 'Ferrous sulphate (30 tablets)', price: 1000, rx: 'otc' },
  { name: 'Cough syrup 100ml', price: 3500, rx: 'otc' },
  { name: 'Loratadine 10mg (10 tablets)', price: 1200, rx: 'otc' },
  { name: 'Chlorpheniramine 4mg (10 tablets)', price: 800, rx: 'otc' },
  { name: 'Buscopan 10mg (10 tablets)', price: 2500, rx: 'otc' },
  { name: 'Gestid antacid (10 tablets)', price: 2000, rx: 'otc' },
  { name: 'Strepsils lozenges (24)', price: 1800, rx: 'otc' },
  { name: 'Iodine solution 25ml', price: 800, rx: 'otc' },
  { name: 'Methylated spirit 200ml', price: 1000, rx: 'otc' },
  { name: 'Adhesive bandages (pack)', price: 500, rx: 'otc' },
  { name: 'Cotton wool 100g', price: 500, rx: 'otc' },
  { name: 'Hand sanitizer 250ml', price: 1200, rx: 'otc' },
  { name: 'Face masks (box of 50)', price: 2500, rx: 'otc' },
  { name: 'Pregnancy test kit', price: 2500, rx: 'otc' },
  { name: 'Malaria rapid test kit', price: 2000, rx: 'otc' },
  { name: 'Insulin 100IU/ml vial', price: 12000, rx: 'pom', cold: true },
];

const UserSchema = new mongoose.Schema(
  {
    firstName: String, lastName: String, email: { type: String, unique: true, lowercase: true },
    phone: String, password: String, role: { type: String, default: 'vendor' },
    isVerified: { type: Boolean, default: true }, isActive: { type: Boolean, default: true },
    whatsappNumber: String,
  },
  { timestamps: true, strict: false },
);

const VendorSchema = new mongoose.Schema({}, { strict: false, timestamps: true });
const ProductSchema = new mongoose.Schema({}, { strict: false, timestamps: true });

const User = mongoose.model('User', UserSchema);
const Vendor = mongoose.model('Vendor', VendorSchema);
const Product = mongoose.model('Product', ProductSchema);

async function main() {
  await mongoose.connect(URI);
  console.log(`Connected to ${mongoose.connection.db!.databaseName}${DRY_RUN ? ' (dry run)' : ''}`);

  let owner = await User.findOne({ email: EMAIL });
  if (!owner) {
    if (DRY_RUN) {
      console.log(`Would create owner ${EMAIL}`);
      owner = { _id: new mongoose.Types.ObjectId() } as any;
    } else {
      owner = await User.create({
        firstName: 'Bernados',
        lastName: 'Pharmacy',
        email: EMAIL,
        phone: PHONE,
        whatsappNumber: PHONE,
        password: await bcrypt.hash(PASSWORD, 10),
        role: 'vendor',
        isVerified: true,
        isActive: true,
      });
      console.log(`Created owner ${EMAIL}`);
    }
  } else {
    console.log(`Owner exists: ${EMAIL}`);
  }

  let vendor = await Vendor.findOne({ owner: owner!._id, storeName: STORE });
  if (!vendor) vendor = await Vendor.findOne({ storeName: STORE });

  const vendorDoc: any = {
    owner: owner!._id,
    storeName: STORE,
    category: 'pharmacy',
    vendorType: 'pharmacy',
    businessType: 'physical_product',
    serviceLocation: 'physical_location',
    description: 'Community pharmacy in Idi-Araba serving LUTH/CMUL students. OTC medicines, prescriptions and essentials.',
    phone: PHONE,
    address: ADDRESS,
    institution: new mongoose.Types.ObjectId(CAMPUS_ID),
    location: { type: 'Point', coordinates: [3.3536, 6.5172] },
    status: 'approved',
    isOnline: true,
    isVisible: true,
    isOpen: true,
    isInsideCampus: false,
    openingTime: '08:00',
    closingTime: '22:00',
    preparationTime: 15,
    pharmacyLicence: {
      pcnPremisesLicence: process.env.PHARMACY_PCN_LICENCE || '',
      superintendentPharmacist: process.env.PHARMACY_SUPT || '',
      superintendentRegNumber: process.env.PHARMACY_SUPT_REG || '',
      licenceExpiresAt: null,
    },
    handlesColdChain: true,
    dispensesControlledDrugs: false,
  };

  if (!vendor) {
    if (DRY_RUN) {
      console.log(`Would create vendor ${STORE}`);
      vendor = { _id: new mongoose.Types.ObjectId() } as any;
    } else {
      vendor = await Vendor.create(vendorDoc);
      console.log(`Created vendor ${STORE} (${vendor._id})`);
    }
  } else {
    if (!DRY_RUN) {
      await Vendor.updateOne({ _id: vendor._id }, { $set: { ...vendorDoc, owner: (vendor as any).owner || owner!._id } });
    }
    console.log(`Updated vendor ${STORE} (${vendor._id})`);
  }

  let created = 0;
  let updated = 0;
  for (const med of CATALOGUE) {
    const payload: any = {
      vendorId: vendor!._id,
      name: med.name,
      price: med.price,
      category: med.category || 'Pharmacy',
      description: `${med.name} dispensed by ${STORE}.`,
      requiresPrescription: med.rx !== 'otc',
      prescriptionType: med.rx,
      isColdChain: !!med.cold,
      isAvailable: true,
      isActive: true,
      trackStock: false,
      images: [],
    };
    if (DRY_RUN) {
      created++;
      continue;
    }
    const existing = await Product.findOne({ vendorId: vendor!._id, name: med.name });
    if (existing) {
      await Product.updateOne({ _id: existing._id }, { $set: payload });
      updated++;
    } else {
      await Product.create(payload);
      created++;
    }
  }

  console.log(`Catalogue: ${created} created, ${updated} updated (${CATALOGUE.length} items)`);
  if (!DRY_RUN) {
    console.log('\nNext:');
    console.log(`  1. Vendor login: ${EMAIL} / ${PASSWORD}`);
    console.log('  2. Confirm PCN licence number, superintendent pharmacist and opening hours in the vendor console.');
    console.log('  3. Place one test order as a student, upload a prescription for an Rx item, and check the pharmacist queue.');
  }
  await mongoose.disconnect();
}

main().catch(async (e) => {
  console.error('Onboarding failed:', e?.message || e);
  await mongoose.disconnect();
  process.exit(1);
});
