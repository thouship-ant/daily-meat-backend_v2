import { Body, Controller, Get, HttpCode, Module, Param, Post, Put, Query, UploadedFile, UploadedFiles, UseInterceptors } from '@nestjs/common';
import { FileFieldsInterceptor, FileInterceptor } from '@nestjs/platform-express';
import { ApiConsumes, ApiOperation, ApiTags } from '@nestjs/swagger';
import { Throttle } from '@nestjs/throttler';
import { Message, Paginated } from '../../common/api-response';
import { Auth, CurrentUser, Public, ResponseMessage } from '../../common/decorators';
import { PaginationDto } from '../../common/dto/pagination.dto';
import { MAX_IMAGE_BYTES } from '../../infrastructure/storage/storage.service';
import { AuthModule } from '../../modules/auth/auth.module';
import { DigiLockerService } from '../../modules/driver-onboarding/digilocker.service';
import { DriverOnboardingModule } from '../../modules/driver-onboarding/driver-onboarding.module';
import { DriverOnboardingService } from '../../modules/driver-onboarding/driver-onboarding.service';
import { DriverInterestService } from '../../modules/driver-onboarding/driver-interest.service';
import { AuthService } from '../../modules/auth/auth.service';
import { DriverDispatchService } from '../../modules/orders/driver-dispatch.service';
import { OrderLifecycleService } from '../../modules/orders/order-lifecycle.service';
import { OrderQueryService } from '../../modules/orders/order-query.service';
import { OrdersModule } from '../../modules/orders/orders.module';
import { presentOrder } from '../../modules/orders/order.presenter';
import { TrackingModule } from '../../modules/tracking/tracking.module';
import { TrackingService } from '../../modules/tracking/tracking.service';
import { toUserView } from '../../modules/users/user.mapper';
import { UsersModule } from '../../modules/users/users.module';
import { UsersService } from '../../modules/users/users.service';
import { ChangePasswordDto, LogoutDto, PushTokenDto, RefreshTokenDto, StaffLoginDto } from '../shared/shared.dto';
import { AdminAssignDto, AttendanceDto, CompletedOrdersQueryDto, OrderLimitDto, BulkOrdersDto, ChooseHubDto, DriverInterestDto, FailDeliveryDto, InterestStatusQueryDto, KycDto, LocationDto, PayoutDto, VehicleDto } from './dto/driver.dto';

const DRIVER_VIEW = { navigation: true } as const; // drivers get map links, never cost/profit

@ApiTags('Driver · Auth')
@Controller('auth')
export class DriverAuthController {
  constructor(
    private readonly auth: AuthService,
    private readonly users: UsersService,
  ) {}

  @Public()
  @Throttle({ default: { limit: 10, ttl: 60_000 } })
  @Post('login')
  @HttpCode(200)
  @ResponseMessage('Signed in.')
  @ApiOperation({ summary: 'Driver sign-in with phone/email and password' })
  login(@Body() dto: StaffLoginDto) {
    return this.auth.loginWithPassword(dto.identifier, dto.password, 'DRIVER');
  }

  @Public()
  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Post('token/refresh')
  @HttpCode(200)
  refresh(@Body() dto: RefreshTokenDto) {
    return this.auth.refresh(dto.refreshToken);
  }

  @Auth('DRIVER')
  @Post('logout')
  @HttpCode(200)
  async logout(@CurrentUser('id') id: string, @Body() dto: LogoutDto) {
    await this.auth.logout(id, dto.pushToken);
    return new Message('Signed out.');
  }

  @Auth('DRIVER')
  @Get('me')
  @ApiOperation({ summary: 'My profile' })
  async me(@CurrentUser('id') id: string) {
    return toUserView(await this.users.getById(id), 'DRIVER');
  }

  @Auth('DRIVER')
  @Put('password')
  @ApiOperation({ summary: 'Change my password' })
  async password(@CurrentUser('id') id: string, @Body() dto: ChangePasswordDto) {
    await this.users.changePassword(id, dto.oldPassword, dto.newPassword);
    return new Message('Password changed.');
  }

  @Auth('DRIVER')
  @Put('push-token')
  async pushToken(@CurrentUser('id') id: string, @Body() dto: PushTokenDto) {
    await this.users.registerPushToken(id, dto);
    return new Message('Push token saved.');
  }
}

@ApiTags('Driver · Onboarding')
@Auth('DRIVER')
@Controller('onboarding')
export class DriverOnboardingController {
  constructor(
    private readonly onboarding: DriverOnboardingService,
    private readonly digilocker: DigiLockerService,
  ) {}

  @Get()
  @ApiOperation({ summary: 'Where I am in the onboarding (steps, saved details, deposit offer, hubs). `required: false` = nothing to do.' })
  state(@CurrentUser('id') id: string) {
    return this.onboarding.state(id);
  }

  @Get('details')
  @ApiOperation({ summary: 'My details on file (home hub, vehicle, selfie, payment details, deposit) and what is still missing' })
  details(@CurrentUser('id') id: string) {
    return this.onboarding.details(id);
  }

  @Put('details/vehicle')
  @ApiOperation({ summary: 'A working driver adds the vehicle details (once)' })
  detailsVehicle(@CurrentUser('id') id: string, @Body() dto: VehicleDto) {
    return this.onboarding.saveDetailsVehicle(id, dto);
  }

  @Post('details/selfie')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('image', { limits: { fileSize: MAX_IMAGE_BYTES } }))
  detailsSelfie(@CurrentUser('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    return this.onboarding.saveDetailsSelfie(id, file);
  }

  @Put('details/payout')
  @ApiOperation({ summary: 'Where my earnings are paid: UPI ID or bank account (once)' })
  detailsPayout(@CurrentUser('id') id: string, @Body() dto: PayoutDto) {
    return this.onboarding.savePayout(id, dto);
  }

  @Put('kyc')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileFieldsInterceptor([{ name: 'front', maxCount: 1 }, { name: 'back', maxCount: 1 }], { limits: { fileSize: MAX_IMAGE_BYTES } }))
  @ApiOperation({ summary: 'Aadhaar KYC: number (only the last 4 digits are kept), name on the card, front and back photos' })
  kyc(@CurrentUser('id') id: string, @Body() dto: KycDto, @UploadedFiles() files: { front?: Express.Multer.File[]; back?: Express.Multer.File[] }) {
    return this.onboarding.saveKyc(id, { aadhaarNumber: dto.aadhaarNumber, name: dto.name }, files?.front?.[0], files?.back?.[0]);
  }

  @Post('digilocker/start')
  @HttpCode(200)
  @ApiOperation({ summary: 'Start DigiLocker verification (off until DigiLocker credentials are configured)' })
  digilockerStart(@CurrentUser('id') id: string) {
    return this.digilocker.start(id);
  }

  @Put('hub')
  @ApiOperation({ summary: 'Choose the city / hub I will work for' })
  hub(@CurrentUser('id') id: string, @Body() dto: ChooseHubDto) {
    return this.onboarding.chooseHub(id, dto.hubId);
  }

  @Post('selfie')
  @ApiConsumes('multipart/form-data')
  @UseInterceptors(FileInterceptor('image', { limits: { fileSize: MAX_IMAGE_BYTES } }))
  selfie(@CurrentUser('id') id: string, @UploadedFile() file?: Express.Multer.File) {
    return this.onboarding.saveSelfie(id, file);
  }

  @Put('vehicle')
  @ApiOperation({ summary: 'Vehicle model, registration number and year of manufacture' })
  vehicle(@CurrentUser('id') id: string, @Body() dto: VehicleDto) {
    return this.onboarding.saveVehicle(id, dto);
  }

  @Post('deposit/start')
  @HttpCode(200)
  @ApiOperation({ summary: 'Starting deposit for the T-shirt and basket: opens the payment session' })
  depositStart(@CurrentUser('id') id: string) {
    return this.onboarding.startDeposit(id);
  }

  @Post('deposit/verify')
  @HttpCode(200)
  @ApiOperation({ summary: 'After the payment sheet closes: the server asks the gateway whether the deposit was paid' })
  depositVerify(@CurrentUser('id') id: string) {
    return this.onboarding.verifyDeposit(id);
  }

  @Post('submit')
  @HttpCode(200)
  @ApiOperation({ summary: 'Send the application to the admin (every step must be done and the deposit paid)' })
  submit(@CurrentUser('id') id: string) {
    return this.onboarding.submit(id);
  }
}

@ApiTags('Driver · Interest (public)')
@Public()
@Controller('interest')
export class DriverInterestController {
  constructor(private readonly interest: DriverInterestService) {}

  @Get('hubs')
  @ApiOperation({ summary: 'Hubs a person can choose from on the "become a delivery partner" form' })
  hubs() {
    return this.interest.hubChoices();
  }

  @Throttle({ default: { limit: 20, ttl: 60_000 } })
  @Get('status')
  @ApiOperation({ summary: 'Has this mobile number already registered its interest? (so the app does not ask again)' })
  async status(@Query() q: InterestStatusQueryDto) {
    return { registered: await this.interest.isRegistered(q.phone) };
  }

  @Throttle({ default: { limit: 5, ttl: 60_000 } })
  @Post()
  @HttpCode(200)
  @ApiOperation({ summary: 'A person who is not a delivery partner yet asks to be told when their hub needs drivers' })
  async submit(@Body() dto: DriverInterestDto) {
    await this.interest.submit(dto);
    return new Message('Thank you! We will contact you by SMS or e-mail when your hub needs delivery partners.');
  }
}

@ApiTags('Driver · Deliveries')
@Auth('DRIVER')
@Controller()
export class DriverOrdersController {
  constructor(
    private readonly queries: OrderQueryService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly tracking: TrackingService,
    private readonly dispatch: DriverDispatchService,
  ) {}

  @Get('dashboard')
  @ApiOperation({ summary: 'Today counts and a 7-day delivered graph' })
  dashboard(@CurrentUser('id') driverId: string) {
    return this.queries.driverStats(driverId);
  }

  // ---- attendance, order limit and offers ----
  @Get('attendance')
  @ApiOperation({ summary: "Today's attendance and my order limit per set" })
  async attendance(@CurrentUser('id') driverId: string) {
    // canEditLimit: only the driver admin (a driver whose number also has the ADMIN role) may change order limits
    return { ...(await this.dispatch.getAttendance(driverId)), canEditLimit: await this.dispatch.isDriverAdmin(driverId) };
  }

  @Put('attendance')
  @ApiOperation({ summary: 'Give my present (or take it back) for today: the earlier the present, the earlier I am offered orders' })
  setAttendance(@CurrentUser('id') driverId: string, @Body() dto: AttendanceDto) {
    return this.dispatch.setPresent(driverId, dto.present, driverId);
  }

  @Put('attendance/limit')
  @ApiOperation({ summary: 'Most orders a driver takes in one set (driver admin only; own limit, or any driver with driverId)' })
  async setLimit(@CurrentUser('id') actorId: string, @Body() dto: OrderLimitDto) {
    const att = await this.dispatch.setOrderLimitBy(actorId, dto.driverId, dto.orderLimit);
    return { ...att, canEditLimit: true };
  }

  @Get('attendance/team')
  @ApiOperation({ summary: 'Driver admin: every driver of every hub with their order limit' })
  teamLimits(@CurrentUser('id') actorId: string) {
    return this.dispatch.teamLimits(actorId);
  }

  @Get('assign-prompt')
  @ApiOperation({ summary: 'Driver admin: orders of a starting set that nobody can take (no driver present), to assign by hand' })
  assignPrompt(@CurrentUser('id') actorId: string) {
    return this.dispatch.assignPrompt(actorId).then((r) => ({
      drivers: r.drivers,
      sets: r.sets.map((s) => ({ setNumber: s.setNumber, startsAt: s.startsAt, orders: s.orders.map((o) => presentOrder(o, DRIVER_VIEW)) })),
    }));
  }

  @Post('assign-prompt/assign')
  @HttpCode(200)
  @ApiOperation({ summary: 'Driver admin: assign these confirmed orders to a driver' })
  assignByAdmin(@CurrentUser('id') actorId: string, @Body() dto: AdminAssignDto) {
    return this.dispatch.assignByDriverAdmin(actorId, dto.driverId, dto.orderIds);
  }

  @Get('offers/current')
  @ApiOperation({ summary: 'The confirmed orders offered to me right now (accept before it runs out)' })
  async currentOffer(@CurrentUser('id') driverId: string) {
    const current = await this.dispatch.currentOffer(driverId);
    if (!current) return { offer: null, orders: [] };
    return {
      offer: { id: current.offer.id, setNumber: current.offer.setNumber, expiresAt: current.offer.expiresAt },
      orders: current.orders.map((o) => presentOrder(o, DRIVER_VIEW)),
    };
  }

  @Post('offers/:id/accept')
  @HttpCode(200)
  @ApiOperation({ summary: 'Accept the offered orders: they are assigned to me' })
  accept(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return this.dispatch.accept(driverId, id);
  }

  @Post('offers/:id/decline')
  @HttpCode(200)
  @ApiOperation({ summary: 'Decline the offer: the next present driver gets it' })
  decline(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return this.dispatch.decline(driverId, id);
  }

  @Get('orders/available')
  @ApiOperation({ summary: 'Open orders of the running sets that I may pick myself (late present, or nobody in the queue can take them)' })
  async available(@CurrentUser('id') driverId: string) {
    const groups = await this.dispatch.available(driverId);
    return groups.map((g) => ({ setNumber: g.setNumber, capacity: g.capacity, orders: g.orders.map((o) => presentOrder(o, DRIVER_VIEW)) }));
  }

  @Post('orders/claim')
  @HttpCode(200)
  @ApiOperation({ summary: 'Pick open orders for myself (up to my limit per set)' })
  claim(@CurrentUser('id') driverId: string, @Body() dto: BulkOrdersDto) {
    return this.dispatch.claim(driverId, dto.orderIds);
  }

  @Get('orders/active')
  @ApiOperation({ summary: 'Orders assigned to me that are not finished yet (oldest first)' })
  async active(@CurrentUser('id') driverId: string) {
    return (await this.queries.activeForDriver(driverId)).map((o) => presentOrder(o, DRIVER_VIEW));
  }

  @Get('orders/completed')
  @ApiOperation({ summary: 'My delivered / failed orders' })
  async completed(@CurrentUser('id') driverId: string, @Query() page: CompletedOrdersQueryDto) {
    const { items, total } = await this.queries.completedForDriver(driverId, page.skip, page.limit, page.from);
    return new Paginated(items.map((o) => presentOrder(o, DRIVER_VIEW)), total, page.page, page.limit);
  }

  // NOTE: the two bulk routes must be declared before ':id' routes.
  @Post('orders/bulk/pick')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark several assigned orders as picked up' })
  bulkPick(@CurrentUser('id') driverId: string, @Body() dto: BulkOrdersDto) {
    return this.bulk(driverId, dto.orderIds, 'PICKED');
  }

  @Post('orders/bulk/out-for-delivery')
  @HttpCode(200)
  @ApiOperation({ summary: 'Mark several picked orders as out for delivery' })
  bulkOut(@CurrentUser('id') driverId: string, @Body() dto: BulkOrdersDto) {
    return this.bulk(driverId, dto.orderIds, 'OUT_FOR_DELIVERY');
  }

  @Get('orders/:id')
  async one(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return presentOrder(await this.queries.getForDriver(driverId, id), DRIVER_VIEW);
  }

  @Post('orders/:id/pick')
  @HttpCode(200)
  @ApiOperation({ summary: 'ASSIGNED -> PICKED' })
  async pick(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return this.step(driverId, id, 'PICKED');
  }

  @Post('orders/:id/out-for-delivery')
  @HttpCode(200)
  @ApiOperation({ summary: 'PICKED -> OUT_FOR_DELIVERY (customer is notified)' })
  async out(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return this.step(driverId, id, 'OUT_FOR_DELIVERY');
  }

  @Post('orders/:id/deliver')
  @HttpCode(200)
  @ApiOperation({ summary: 'OUT_FOR_DELIVERY -> DELIVERED (COD is marked paid)' })
  async deliver(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return this.step(driverId, id, 'DELIVERED');
  }

  @Post('orders/:id/fail')
  @HttpCode(200)
  @ApiOperation({ summary: 'OUT_FOR_DELIVERY -> FAILED with a reason' })
  async fail(@CurrentUser('id') driverId: string, @Param('id') id: string, @Body() dto: FailDeliveryDto) {
    return this.step(driverId, id, 'FAILED', dto.reason);
  }

  @Post('orders/:id/arrived')
  @HttpCode(200)
  @ApiOperation({ summary: 'Tell the customer I have arrived (sent once per order)' })
  arrived(@CurrentUser('id') driverId: string, @Param('id') id: string) {
    return this.tracking.arrived(driverId, id);
  }

  @Post('location')
  @HttpCode(200)
  @ApiOperation({ summary: 'Report my position for the orders I am carrying' })
  location(@CurrentUser('id') driverId: string, @Body() dto: LocationDto) {
    const { orderIds, ...fix } = dto;
    return this.tracking.report(driverId, orderIds, fix);
  }

  private async step(driverId: string, orderId: string, to: 'PICKED' | 'OUT_FOR_DELIVERY' | 'DELIVERED' | 'FAILED', reason?: string) {
    const { order } = await this.lifecycle.transition(orderId, to, 'DRIVER', { driverId, reason });
    if (to === 'OUT_FOR_DELIVERY') await this.dispatch.ensurePresent(driverId); // out delivering = working today
    return presentOrder(order, DRIVER_VIEW);
  }

  /** Applies one transition to many orders; reports which succeeded instead of failing the whole batch. */
  private async bulk(driverId: string, orderIds: string[], to: 'PICKED' | 'OUT_FOR_DELIVERY') {
    const updated: string[] = [];
    const skipped: Array<{ orderId: string; reason: string }> = [];
    for (const id of [...new Set(orderIds)]) {
      try {
        await this.lifecycle.transition(id, to, 'DRIVER', { driverId });
        updated.push(id);
      } catch (e) {
        skipped.push({ orderId: id, reason: (e as Error).message });
      }
    }
    if (to === 'OUT_FOR_DELIVERY' && updated.length) await this.dispatch.ensurePresent(driverId); // out delivering = working today
    return new Message(`${updated.length} order(s) updated.`, { updated, skipped });
  }
}

@Module({
  imports: [AuthModule, UsersModule, OrdersModule, TrackingModule, DriverOnboardingModule],
  controllers: [DriverAuthController, DriverOnboardingController, DriverInterestController, DriverOrdersController],
})
export class DriverApiModule {}
