import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { ConsultationOffering, ConsultationOfferingSchema } from './schemas/consultation-offering.schema';
import { ConsultationsService } from './consultations.service';
import { ConsultationsRefundCron } from './consultations-refund.cron';
import { JitsiService } from './jitsi.service';
import { ConsultationsController } from './consultations.controller';
import { ConsultationsPublicController } from './consultations.public.controller';
import { WalletsModule } from '../wallets/wallets.module';
import { NotificationsModule } from '../notifications/notifications.module';
import { RealtimeModule } from '../realtime/realtime.module';
import { PaymentsModule } from '../payments/payments.module';
import { ConsultationPayment, ConsultationPaymentSchema } from './schemas/consultation-payment.schema';
import { PharmacyConversation, PharmacyConversationSchema } from '../pharmacy-chat/schemas/pharmacy-conversation.schema';
import { Schema } from 'mongoose';

@Module({
  imports: [
    MongooseModule.forFeature([
      { name: ConsultationOffering.name, schema: ConsultationOfferingSchema },
      { name: ConsultationPayment.name, schema: ConsultationPaymentSchema },
      { name: PharmacyConversation.name, schema: PharmacyConversationSchema },
      { name: 'Vendor', schema: new Schema({}, { strict: false, collection: 'vendors' }) },
      { name: 'User', schema: new Schema({}, { strict: false, collection: 'users' }) },
      { name: 'SystemSetting', schema: new Schema({}, { strict: false, collection: 'systemsettings' }) },
    ]),
    WalletsModule,
    NotificationsModule,
    RealtimeModule,
    PaymentsModule,
  ],
  controllers: [ConsultationsController, ConsultationsPublicController],
  providers: [ConsultationsService, ConsultationsRefundCron, JitsiService],
  exports: [ConsultationsService],
})
export class ConsultationsModule {}
