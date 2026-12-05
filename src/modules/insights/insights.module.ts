import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { Schema } from 'mongoose';
import { SearchLog, SearchLogSchema } from './schemas/search-log.schema';
import { InsightsService } from './insights.service';
import { InsightsController } from './insights.controller';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: SearchLog.name, schema: SearchLogSchema },
      { name: 'Vendor', schema: new Schema({}, { strict: false, collection: 'vendors' }) },
      { name: 'Product', schema: new Schema({}, { strict: false, collection: 'products' }) },
      { name: 'Order', schema: new Schema({}, { strict: false, collection: 'orders' }) },
      { name: 'PharmacyConversation', schema: new Schema({}, { strict: false, collection: 'pharmacyconversations' }) },
    ]),
  ],
  controllers: [InsightsController],
  providers: [InsightsService],
  exports: [InsightsService],
})
export class InsightsModule {}
