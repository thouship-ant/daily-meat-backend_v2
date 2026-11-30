import { Injectable, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { EventEmitter2 } from '@nestjs/event-emitter';
import { Prisma } from '@prisma/client';
import { randomInt } from 'crypto';
import { ApiException, ErrorCode } from '../../common/api-error';
import { AuthUser } from '../../common/decorators';
import { DomainEvents, OrderPlacedEvent } from '../../common/events/domain-events';
import { toMoney } from '../../common/utils/money';
import { istMinutesNow, istToday } from '../../common/utils/time';
import { CashfreeGateway } from '../../infrastructure/payments/cashfree.gateway';
import { PrismaService, Tx } from '../../infrastructure/prisma/prisma.service';
import { CouponsService } from '../coupons/coupons.service';
import { HubsService, HubView } from '../hubs/hubs.service';
import { DeliverySlotsService } from './delivery-slots.service';
import { OrderLifecycleService } from './order-lifecycle.service';

export interface PlaceOrderItem {
  variantId: string;
  quantity: number;
  instruction?: string;
}

export interface PlaceOrderAddress {
  title?: string;
  street: string;
  city: string;
  pincode: string;
  latitude?: number;
  longitude?: number;
}

export interface PlaceOrderInput {
  items: PlaceOrderItem[];
  address: PlaceOrderAddress;
  paymentMethod?: 'COD' | 'ONLINE';
  deliveryInstruction?: string;
  deliveryDate?: string; // YYYY-MM-DD, scheduled order
  deliverySlotId?: string;
  couponCode?: string;
  couponId?: string;
}

export interface PlacedOrder {
  orderId: string;
  status: string;
  amounts: { subtotal: number; discount: number; deliveryCharge: number; total: number };
  coupon: { id: string; code: string } | null;
  payment: {
    method: 'COD' | 'ONLINE';
    status: string;
    sessionId: string | null;
    gatewayOrderId: string | null;
    environment: 'PRODUCTION' | 'SANDBOX' | null;
  };
}

const MAX_SCHEDULE_DAYS = 14;
const MARINADE_ORDER_FROM_MIN = 18 * 60; // 6 PM IST
const MARINADE_ORDER_TO_MIN = 22 * 60; // 10 PM IST

/**
 * Places a customer order. Everything money-related is computed on the server from the database:
 * unit prices, product names, the delivery fee (from the hub's rules) and the coupon discount.
 * The client only says WHAT it wants (variant ids + quantities) - v1 trusted client-sent fees and names.
 */
@Injectable()
export class OrderPlacementService {
  private readonly logger = new Logger(OrderPlacementService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly hubs: HubsService,
    private readonly coupons: CouponsService,
    private readonly slots: DeliverySlotsService,
    private readonly lifecycle: OrderLifecycleService,
    private readonly gateway: CashfreeGateway,
    private readonly events: EventEmitter2,
    private readonly config: ConfigService,
  ) {}

  async place(user: AuthUser, input: PlaceOrderInput): Promise<PlacedOrder> {
    const paymentMethod = input.paymentMethod ?? 'COD';
    const items = this.mergeItems(input.items);
    if (!items.length) throw ApiException.badRequest(ErrorCode.EMPTY_ORDER, 'Order must contain at least one item.');

    const { hub, slot, deliveryDate, pin } = await this.prepare(user.id, input, await this.basketKind(items));

    // ---- 2. place it atomically (retry on the rare order-id collision) ----
    const created = await this.withOrderIdRetry(() =>
      this.prisma.$transaction(
        async (tx) => {
          const pricing = await this.price(tx, user.id, items, hub, pin, input, paymentMethod, true, deliveryDate);
          const { lines, subtotal, totalCost, deliveryCharge, earlyDiscount, packagingCharge, discount, total, validated } = pricing;
          const couponId = validated?.coupon.id ?? null;
          const couponCode = validated?.coupon.code ?? null;

          // the slot may only take so many orders per hub and day (set in Manage Delivery Slots)
          if (slot && deliveryDate) await this.slots.assertHasRoom(tx, slot, deliveryDate, hub.id);

          const id = this.generateOrderId();
          const order = await tx.order.create({
            data: {
              id,
              user: { connect: { id: user.id } },
              hub: { connect: { id: hub.id } },
              subtotalAmount: subtotal,
              deliveryCharge,
              packagingCharge,
              earlyDiscount,
              discountAmount: discount,
              totalAmount: total,
              totalCost,
              totalProfit: toMoney(total - deliveryCharge - totalCost),
              paymentMethod,
              deliveryDate: deliveryDate ? new Date(`${deliveryDate}T00:00:00.000Z`) : null,
              deliverySlotId: slot?.id ?? null,
              deliverySlotLabel: slot?.label ?? null,
              deliveryInstruction: input.deliveryInstruction ?? null,
              couponCodeSnapshot: couponCode,
              ...(couponId ? { coupon: { connect: { id: couponId } } } : {}),
              addressTitle: input.address.title ?? null,
              addressStreet: input.address.street,
              addressCity: input.address.city,
              addressPincode: input.address.pincode,
              addressLatitude: pin?.latitude ?? null,
              addressLongitude: pin?.longitude ?? null,
              items: { create: lines },
            },
          });

          if (validated) {
            await this.coupons.redeem(tx, { couponId: validated.coupon.id, userId: user.id, orderId: id, discountAmount: discount });
          }
          return { order, couponId, couponCode };
        },
        { timeout: 15_000 },
      ),
    );
    const { order } = created;

    // ---- 3. online payment: talk to the gateway AFTER the DB transaction (no HTTP call holding a transaction open) ----
    let sessionId: string | null = null;
    let gatewayOrderId: string | null = null;
    if (paymentMethod === 'ONLINE') {
      try {
        const dbUser = await this.prisma.user.findUniqueOrThrow({
          where: { id: user.id },
          select: { id: true, name: true, email: true, phone: true },
        });
        const gw = await this.gateway.createOrder({ id: order.id, amount: Number(order.totalAmount) }, dbUser);
        sessionId = gw.paymentSessionId;
        gatewayOrderId = gw.cfOrderId;
        await this.prisma.order.update({ where: { id: order.id }, data: { cfOrderId: gatewayOrderId, paymentSessionId: sessionId } });
      } catch (e) {
        await this.lifecycle.abandonUnpaid(order.id, 'Could not start online payment').catch(() => undefined);
        throw e;
      }
    } else {
      // COD orders are live immediately; ONLINE orders announce themselves once payment is confirmed.
      const full = await this.lifecycle.load(order.id);
      this.events.emit(DomainEvents.OrderPlaced, {
        order: this.lifecycle.summarize(full),
        paymentMethod,
      } satisfies OrderPlacedEvent);
    }

    return {
      orderId: order.id,
      status: order.status,
      amounts: {
        subtotal: Number(order.subtotalAmount),
        discount: Number(order.discountAmount),
        deliveryCharge: Number(order.deliveryCharge),
        total: Number(order.totalAmount),
      },
      coupon: created.couponId ? { id: created.couponId, code: created.couponCode! } : null,
      payment: {
        method: paymentMethod,
        status: order.paymentStatus,
        sessionId,
        gatewayOrderId,
        environment: paymentMethod === 'ONLINE' ? this.gateway.environment : null,
      },
    };
  }

  /** Price preview for the checkout screen: same rules as `place`, nothing is written. */
  async quote(user: AuthUser, input: PlaceOrderInput) {
    const paymentMethod = input.paymentMethod ?? 'COD';
    const items = this.mergeItems(input.items);
    if (!items.length) throw ApiException.badRequest(ErrorCode.EMPTY_ORDER, 'Order must contain at least one item.');
    const { hub, slot, deliveryDate, pin } = await this.prepare(user.id, input, await this.basketKind(items));
    const p = await this.price(this.prisma, user.id, items, hub, pin, input, paymentMethod, false, deliveryDate);
    return {
      hubId: hub.id,
      amounts: { subtotal: p.subtotal, deliveryCharge: p.deliveryCharge, packagingCharge: p.packagingCharge, earlyDiscount: p.earlyDiscount, discount: p.discount, total: p.total },
      freeDeliveryThreshold: hub.deliveryFeeStrategy === 'amount' ? hub.minOrderForFreeDelivery : null,
      coupon: p.validated ? { id: p.validated.coupon.id, code: p.validated.coupon.code } : null,
      schedule: { date: deliveryDate, slotId: slot?.id ?? null, slotLabel: slot?.label ?? null },
      codAvailable: p.total <= Number(this.config.get('COD_MAX_AMOUNT') ?? 3000),
    };
  }

  /**
   * Cash on Delivery is available up to COD_MAX_AMOUNT (default Rs. 3000). The old "pay online first / only one open
   * order" exception is gone: when an online payment fails, the SAME order carries on as COD (up to the limit) or is
   * held as FAILED (above it), see OrderLifecycleService.onlinePaymentFailed. Kept for app builds that still ask.
   */
  codStatus(_userId?: string) {
    const limit = Number(this.config.get('COD_MAX_AMOUNT') ?? 3000);
    return Promise.resolve({
      limit,
      unpaidOnlineAttempts: 0,
      openOverLimitCod: 0,
      fallbackAllowed: false,
      reason: 'PAY_ONLINE_FIRST' as const,
      message: `Cash on Delivery is not available for orders above Rs. ${limit}. Please pay online.`,
    });
  }

  /** Checks where/when the order can be delivered (hub, pause, slot, date, opening hours). Throws coded errors. */
  private async prepare(userId: string, input: PlaceOrderInput, kind: 'MEAT' | 'MARINADE' = 'MEAT') {
    const hub = await this.hubs.findForPincode(input.address.pincode);
    if (!hub) {
      throw ApiException.badRequest(
        ErrorCode.AREA_NOT_SERVICEABLE,
        `Sorry, we do not deliver to pincode ${input.address.pincode} yet.`,
      );
    }
    if (hub.ordersPaused) {
      throw ApiException.badRequest(
        ErrorCode.ORDERS_PAUSED,
        hub.pauseReason || 'We are temporarily not accepting new orders. Please check back soon!',
      );
    }

    let slot = input.deliverySlotId ? await this.slots.getActive(input.deliverySlotId) : null;
    let deliveryDate = this.validateDeliveryDate(input.deliveryDate);

    if (kind === 'MARINADE') {
      // Marinades: ordered every evening 6 PM - 10 PM, delivered the next day (10:30 AM - 12:30 PM slot)
      const now = istMinutesNow();
      if (now < MARINADE_ORDER_FROM_MIN || now >= MARINADE_ORDER_TO_MIN) {
        throw ApiException.badRequest(ErrorCode.STORE_CLOSED, 'Marinades can be ordered every evening between 6 PM and 10 PM, for delivery the next day.');
      }
      const tomorrow = new Date(Date.parse(`${istToday()}T00:00:00Z`) + 86_400_000).toISOString().slice(0, 10);
      if (deliveryDate && deliveryDate !== tomorrow) {
        throw ApiException.badRequest(ErrorCode.VALIDATION_FAILED, 'Marinades are delivered the next day only.');
      }
      deliveryDate = tomorrow;
      if (!slot) slot = (await this.slots.listActive()).find((s) => s.kind === 'MARINADE') ?? null;
      if (!slot || slot.kind !== 'MARINADE') {
        throw ApiException.badRequest('SLOT_UNAVAILABLE', 'The marinade delivery slot (10:30 AM - 12:30 PM) is not available.');
      }
    } else if (slot && slot.kind === 'MARINADE') {
      throw ApiException.badRequest('SLOT_UNAVAILABLE', 'That delivery slot is only for marinades.');
    }

    // An ASAP order (no date, no slot) is only possible while the store is open.
    if (!deliveryDate && !slot && !this.hubs.isOpenNow(hub, istMinutesNow())) {
      throw ApiException.badRequest(
        ErrorCode.STORE_CLOSED,
        'Store is currently closed. Please select a delivery slot for tomorrow.',
      );
    }
    const pin = await this.resolvePin(userId, input.address);
    return { hub, slot, deliveryDate, pin };
  }

  /**
   * Prices a basket from the database: unit prices, delivery fee, coupon, COD limit.
   * With `lock` (inside the order transaction) the coupon row is locked so concurrent orders cannot overspend it.
   */
  private async price(
    db: Tx,
    userId: string,
    items: PlaceOrderItem[],
    hub: HubView,
    pin: { latitude: number; longitude: number } | null,
    input: PlaceOrderInput,
    paymentMethod: 'COD' | 'ONLINE',
    lock: boolean,
    deliveryDate: string | null = null,
  ) {
    const variants = await db.productVariant.findMany({
      where: { id: { in: items.map((i) => i.variantId) } },
      include: { product: { select: { id: true, name: true, isActive: true, category: { select: { isActive: true } } } } },
    });
    const byId = new Map(variants.map((v) => [v.id, v]));

    let subtotal = 0;
    let totalCost = 0;
    const lines: Prisma.OrderItemCreateWithoutOrderInput[] = [];
    for (const item of items) {
      const v = byId.get(item.variantId);
      if (!v || !v.isActive || !v.inStock || !v.product.isActive || !v.product.category.isActive) {
        throw ApiException.badRequest(
          ErrorCode.ITEM_UNAVAILABLE,
          v ? `${v.product.name} (${v.weight}) is currently unavailable.` : 'An item in your cart is no longer available.',
          { variantId: item.variantId },
        );
      }
      const unit = toMoney(v.discountedPrice || v.price);
      const cost = toMoney(v.costPrice ?? 0);
      subtotal += unit * item.quantity;
      totalCost += cost * item.quantity;
      lines.push({
        product: { connect: { id: v.productId } },
        variant: { connect: { id: v.id } },
        productNameSnapshot: v.product.name,
        variantNameSnapshot: v.weight,
        quantity: item.quantity,
        price: unit,
        costPriceSnapshot: cost,
        instruction: item.instruction ?? null,
      });
    }
    subtotal = toMoney(subtotal);
    totalCost = toMoney(totalCost);

    const grossDelivery = this.hubs.calculateDeliveryFee(hub, {
      subtotal,
      latitude: pin?.latitude ?? null,
      longitude: pin?.longitude ?? null,
    });
    // placed before the hub's early cut-off (India time): Rs. off the delivery fee by the order value
    const daysAhead = deliveryDate ? Math.round((Date.parse(`${deliveryDate}T00:00:00Z`) - Date.parse(`${istToday()}T00:00:00Z`)) / 86_400_000) : 0;
    const earlyDiscount = this.hubs.earlyDiscount(hub, { subtotal, deliveryFee: grossDelivery, minutesNow: istMinutesNow(), daysAhead });
    const deliveryCharge = toMoney(grossDelivery - earlyDiscount);
    // a hub that charges delivery by distance also charges for the packaging
    const packagingCharge = hub.deliveryFeeStrategy === 'distance' ? toMoney(hub.packagingChargeAmount ?? 0) : 0;
    const beforeDiscount = toMoney(subtotal + deliveryCharge + packagingCharge);

    let discount = 0;
    let validated: Awaited<ReturnType<CouponsService['validateOrThrow']>> | null = null;
    if (input.couponCode || input.couponId) {
      validated = await this.coupons.validateOrThrow(
        { userId, orderTotal: beforeDiscount, code: input.couponCode, couponId: input.couponId },
        db,
        lock,
      );
      discount = validated.discountAmount;
    }

    const total = toMoney(beforeDiscount - discount);
    const codMax = Number(this.config.get('COD_MAX_AMOUNT') ?? 3000);
    if (paymentMethod === 'COD' && total > codMax) {
      throw ApiException.badRequest(
        ErrorCode.COD_LIMIT_EXCEEDED,
        `Cash on Delivery is not available for orders above Rs. ${codMax}. Please pay online.`,
        { limit: codMax, reason: 'PAY_ONLINE_FIRST' },
      );
    }
    return { lines, subtotal, totalCost, deliveryCharge, earlyDiscount, packagingCharge, discount, total, validated };
  }

  // ---------- helpers ----------

  /** MEAT or MARINADE for the whole basket; the two kinds cannot be ordered together (different order and delivery times). */
  private async basketKind(items: PlaceOrderItem[]): Promise<'MEAT' | 'MARINADE'> {
    const rows = await this.prisma.productVariant.findMany({
      where: { id: { in: items.map((i) => i.variantId) } },
      select: { product: { select: { category: { select: { kind: true } } } } },
    });
    const kinds = new Set(rows.map((r) => r.product.category.kind));
    if (kinds.has('MARINADE') && kinds.size > 1) {
      throw ApiException.badRequest(
        ErrorCode.VALIDATION_FAILED,
        'Marinades are ordered and delivered separately. Please place meat / sea food and marinades as two orders.',
      );
    }
    return kinds.has('MARINADE') ? 'MARINADE' : 'MEAT';
  }

  /** Two lines for the same variant become one (quantities add up). */
  mergeItems(items: PlaceOrderItem[]): PlaceOrderItem[] {
    const map = new Map<string, PlaceOrderItem>();
    for (const i of items ?? []) {
      const existing = map.get(i.variantId);
      if (existing) existing.quantity += i.quantity;
      else map.set(i.variantId, { ...i });
    }
    return [...map.values()];
  }

  private validateDeliveryDate(date?: string): string | null {
    if (!date) return null;
    const today = istToday();
    const max = new Date(Date.parse(`${today}T00:00:00Z`) + MAX_SCHEDULE_DAYS * 86_400_000).toISOString().slice(0, 10);
    if (date < today) throw ApiException.badRequest(ErrorCode.VALIDATION_FAILED, 'Delivery date cannot be in the past.');
    if (date > max) {
      throw ApiException.badRequest(ErrorCode.VALIDATION_FAILED, `Orders can be scheduled at most ${MAX_SCHEDULE_DAYS} days ahead.`);
    }
    return date;
  }

  /** Prefers the pin of the customer's saved address (set deliberately on a map) over the one sent with the request. */
  private async resolvePin(userId: string, a: PlaceOrderAddress): Promise<{ latitude: number; longitude: number } | null> {
    const saved = await this.prisma.address.findFirst({
      where: { userId, street: a.street, city: a.city, pincode: a.pincode },
      select: { latitude: true, longitude: true },
    });
    if (saved) return { latitude: saved.latitude, longitude: saved.longitude };
    if (a.latitude != null && a.longitude != null) return { latitude: a.latitude, longitude: a.longitude };
    return null;
  }

  private generateOrderId() {
    return `ODDM${randomInt(10000, 100000)}`;
  }

  private async withOrderIdRetry<T>(fn: () => Promise<T>, attempts = 4): Promise<T> {
    for (let i = 1; ; i++) {
      try {
        return await fn();
      } catch (e) {
        const collision =
          e instanceof Prisma.PrismaClientKnownRequestError &&
          e.code === 'P2002' &&
          /orders_pkey|\bid\b/.test(String(e.meta?.target ?? ''));
        if (!collision || i >= attempts) throw e;
        this.logger.warn('Order id collision, retrying with a new id');
      }
    }
  }
}
