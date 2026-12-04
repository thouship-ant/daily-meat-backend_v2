import { Prisma } from '@prisma/client';
import { distanceKm } from '../../common/utils/geo';
import { toDateOnly } from '../../common/utils/time';
import { toMoney } from '../../common/utils/money';
import { onlinePayState } from './cod-online-payment';

/** What every order query loads, so presenters never trigger lazy loads. */
export const ORDER_INCLUDE = {
  items: { include: { product: { select: { imageUrl: true } } }, orderBy: { createdAt: 'asc' } },
  user: { select: { id: true, name: true, phone: true } },
  driver: { select: { id: true, name: true, phone: true } },
  hub: { select: { id: true, name: true, latitude: true, longitude: true } },
} satisfies Prisma.OrderInclude;

export type OrderWithRelations = Prisma.OrderGetPayload<{ include: typeof ORDER_INCLUDE }>;

export interface PresentOptions {
  /** cost & profit - admin only */
  financials?: boolean;
  /** maps link for the driver app */
  navigation?: boolean;
}

const num = (v: Prisma.Decimal | number | null | undefined) => (v == null ? null : toMoney(Number(v)));

export function presentOrder(o: OrderWithRelations, opts: PresentOptions = {}) {
  const formatted = [o.addressStreet, o.addressCity, o.addressPincode].filter(Boolean).join(', ');
  return {
    id: o.id,
    status: o.status,
    createdAt: o.createdAt,
    updatedAt: o.updatedAt,
    deliveredAt: o.deliveredAt,
    // when the driver set off with it: orders that left together are one trip (the driver app chains their distance)
    outForDeliveryAt: o.outForDeliveryAt ?? null,
    payment: {
      method: o.paymentMethod,
      status: o.paymentStatus,
      // what the apps print: COD orders are "COD - Pending" until paid; a failed online payment is "Online - Failed"
      label: o.paymentMethod === 'COD'
        ? (o.paymentStatus === 'PAID' ? 'COD - Paid' : 'COD - Pending')
        : o.paymentStatus === 'FAILED' ? 'Online - Failed' : o.paymentStatus === 'PAID' ? 'Online - Paid' : 'Online - Pending',
      attempts: o.paymentAttempts ?? 0,
      // a COD order can still be paid online until it is out for delivery (+5 minutes)
      onlinePayAvailable: onlinePayState(o).available,
      onlinePayClosesAt: onlinePayState(o).closesAt,
    },
    amounts: {
      subtotal: num(o.subtotalAmount) ?? 0,
      discount: num(o.discountAmount) ?? 0,
      deliveryCharge: num(o.deliveryCharge) ?? 0,
      packagingCharge: num(o.packagingCharge) ?? 0,
      earlyDiscount: num(o.earlyDiscount) ?? 0,
      total: num(o.totalAmount) ?? 0,
      // set when a later price drop was applied: what the order cost when it was placed
      originalTotal: num(o.originalTotalAmount),
      ...(opts.financials ? { totalCost: num(o.totalCost) ?? 0, totalProfit: num(o.totalProfit) ?? 0 } : {}),
    },
    coupon: o.couponId ? { id: o.couponId, code: o.couponCodeSnapshot } : null,
    schedule: {
      date: toDateOnly(o.deliveryDate),
      slotId: o.deliverySlotId,
      slotLabel: o.deliverySlotLabel,
      isScheduled: !!o.deliveryDate,
    },
    deliveryInstruction: o.deliveryInstruction,
    failureReason: o.failureReason,
    addressChangeRequestedAt: o.addressChangeRequestedAt,
    address: {
      title: o.addressTitle,
      street: o.addressStreet,
      city: o.addressCity,
      pincode: o.addressPincode,
      latitude: o.addressLatitude != null ? Number(o.addressLatitude) : null,
      longitude: o.addressLongitude != null ? Number(o.addressLongitude) : null,
      formatted,
      ...(opts.navigation && formatted
        ? {
            navigationUrl:
              o.addressLatitude != null && o.addressLongitude != null
                ? `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${o.addressLatitude},${o.addressLongitude}`
                : `https://www.google.com/maps/dir/?api=1&travelmode=driving&destination=${encodeURIComponent(formatted)}`,
          }
        : {}),
    },
    // the hub's map position is only for the driver app (it works out the pick-up distance for earnings)
    hub: o.hub ? (opts.navigation ? o.hub : { id: o.hub.id, name: o.hub.name }) : null,
    customer: o.user ?? null,
    driver: o.driver ?? null,
    items: o.items.map((i) => ({
      id: i.id,
      productId: i.productId,
      variantId: i.variantId,
      name: i.productNameSnapshot,
      variant: i.variantNameSnapshot,
      imageUrl: i.product?.imageUrl ?? null,
      quantity: i.quantity,
      unitPrice: num(i.price) ?? 0,
      lineTotal: toMoney(Number(i.price) * i.quantity),
      originalUnitPrice: num(i.originalPrice),
      instruction: i.instruction,
    })),
    itemCount: o.items.reduce((n, i) => n + i.quantity, 0),
    ...(opts.financials ? { distanceKm: kmFromHub(o) } : {}),
  };
}

/** Straight-line km from the hub to the delivery pin (what distance-based delivery fees use); null without a pin. */
function kmFromHub(o: OrderWithRelations): number | null {
  if (!o.hub || o.addressLatitude == null || o.addressLongitude == null) return null;
  const km = distanceKm(Number(o.addressLatitude), Number(o.addressLongitude), o.hub.latitude, o.hub.longitude);
  return Math.round(km * 10) / 10;
}

export type OrderView = ReturnType<typeof presentOrder>;
