import { Module } from '@nestjs/common';
import { MongooseModule } from '@nestjs/mongoose';
import { OrdersService } from './orders.service';
import { RefillReminderCron } from './refill-reminder.cron';
import { OrdersController } from './orders.controller';
import { NotificationsModule } from '../notifications/notifications.module';
import { QueuesModule } from '../queues/queues.module';
import { WalletsModule } from '../wallets/wallets.module';
import { forwardRef } from '@nestjs/common';
import { Order, OrderSchema } from './schemas/order.schema';
import { Vendor, VendorSchema } from '../vendors/schemas/vendor.schema';
import { Product, ProductSchema } from '../products/schemas/product.schema';
import { Errander, ErranderSchema } from '../erranders/schemas/errander.schema';
import { User, UserSchema } from '../users/schemas/user.schema';
import { MenuItem, MenuItemSchema } from '../menu/schemas/menu-item.schema';
import { MenuPack, MenuPackSchema } from '../menu/schemas/menu-pack.schema';
import { SystemSetting, SystemSettingSchema } from '../admin/schemas/system-setting.schema';

import { PaymentsModule } from '../payments/payments.module';
import { ChatModule } from '../chat/chat.module';
import { ScheduleModule } from '@nestjs/schedule';
import { UsersModule } from '../users/users.module';
import { BatchDeliveryService } from './batch-delivery.service';
import { RewardsModule } from '../rewards/rewards.module';
import { SimulationController } from './simulation.controller';
import { NegotiationService } from './services/negotiation.service';
import { NegotiationGateway } from './gateways/negotiation.gateway';

import { PromoCodesModule } from '../promo-codes/promo-codes.module';

import { ErrandPool, ErrandPoolSchema } from './schemas/errand-pool.schema';
import { DeliveryBid, DeliveryBidSchema } from './schemas/delivery-bid.schema';
import { ExamModeModule } from '../exam-mode/exam-mode.module';
import { ErrandersModule } from '../erranders/erranders.module';
import { InstitutionsModule } from '../institutions/institutions.module';

import { OrderSchedulerService } from './cron/order-scheduler.service';

import { RecurringOrder, RecurringOrderSchema } from './schemas/recurring-order.schema';
import { RecurringOrdersService } from './recurring-orders.service';
import { RecurringOrdersController } from './recurring-orders.controller';
import { SubstituteTimeoutService } from './substitute-timeout.service';
import { RecurringOrdersCronService } from './recurring-orders-cron.service';
import { OrdersExpiryCron } from './orders-expiry.cron';


@Module({
  imports: [
    MongooseModule.forFeature([
      { name: Order.name, schema: OrderSchema },
      { name: Vendor.name, schema: VendorSchema },
      { name: Product.name, schema: ProductSchema },
      { name: Errander.name, schema: ErranderSchema },
      { name: User.name, schema: UserSchema },
      { name: MenuItem.name, schema: MenuItemSchema },
      { name: MenuPack.name, schema: MenuPackSchema },
      { name: SystemSetting.name, schema: SystemSettingSchema },
      { name: ErrandPool.name, schema: ErrandPoolSchema },
      { name: DeliveryBid.name, schema: DeliveryBidSchema },
      { name: RecurringOrder.name, schema: RecurringOrderSchema },
    ]),
    NotificationsModule,
    ChatModule,
    ScheduleModule.forRoot(),
    UsersModule,
    forwardRef(() => QueuesModule),
    forwardRef(() => WalletsModule),
    forwardRef(() => PaymentsModule),
    RewardsModule,
    PromoCodesModule,
    forwardRef(() => ExamModeModule),
    forwardRef(() => ErrandersModule),
    // Exports InstitutionResolver so order lists can be scoped to a campus.
    InstitutionsModule,
  ],
  controllers: [OrdersController, SimulationController, RecurringOrdersController],
  providers: [OrdersService, BatchDeliveryService, OrderSchedulerService, NegotiationService, NegotiationGateway, RecurringOrdersService, RecurringOrdersCronService, SubstituteTimeoutService, OrdersExpiryCron, RefillReminderCron],
  exports: [OrdersService, BatchDeliveryService, NegotiationService, RecurringOrdersService, MongooseModule],
})
export class OrdersModule {}
