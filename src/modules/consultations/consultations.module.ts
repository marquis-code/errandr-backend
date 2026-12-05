import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ConsultationOffering, ConsultationOfferingSchema } from './schemas/consultation-offering.schema';
import { ConsultationsService } from './consultations.service';
import { ConsultationsRefundCron } from './consultations-refund.cron';
import { ConsultationsController } from './consultations.controller';
import { ConsultationsPublicController } from './consultations.public.controller';
import { WalletsModule } from '../wallets/wallets.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { PharmacyConversation, PharmacyConversationSchema } from '../pharmacy-chat/schemas/pharmacy-conversation.schema';
import { Schema } from 'mongoose';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ConsultationOffering.name, schema: ConsultationOfferingSchema },
      { name: PharmacyConversation.name, schema: PharmacyConversationSchema },
      { name: 'Vendor', schema: new Schema({}, { strict: false, collection: 'vendors' }) },
      { name: 'User', schema: new Schema({}, { strict: false, collection: 'users' }) },
      { name: 'SystemSetting', schema: new Schema({}, { strict: false, collection: 'systemsettings' }) },
    ]),
    WalletsModule,
    NotificationsModule,
    RealtimeModule,
  ],
  controllers: [ConsultationsController, ConsultationsPublicController],
  providers: [ConsultationsService, ConsultationsRefundCron],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
