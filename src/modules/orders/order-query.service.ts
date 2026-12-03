import { DriverHubsService } from '../users/driver-hubs.service';
import { HubIds, hubIs } from '../../common/hub-scope';
import { Injectable } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { ApiException } from '../../common/api-error';
import { distanceKm } from '../../common/utils/geo';
import { toMoney } from '../../common/utils/money';
import { DateRange, istRange, startOfIstDay } from '../../common/utils/time';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';
import { ORDER_INCLUDE, OrderWithRelations } from './order.presenter';
import { ACTIVE_DELIVERY_STATUSES, OPEN_STATUSES } from './order-status';

export interface AdminOrderFilter {
  status?: OrderStatus;
  /** any of these statuses (wins over `status`) */
  statuses?: OrderStatus[];
  hubId?: HubIds;
  driverId?: string;
  period?: string; // today | week | month | custom
  startDate?: string;
  endDate?: string;
  q?: string;
  /** true = only online orders still waiting for payment; false = leave them out */
  paymentPending?: boolean;
  /** only orders scheduled for tomorrow (IST) or later */
  upcoming?: boolean;
  skip: number;
  take: number;
}

/** Orders the admin should see: COD, paid/refunded online, online orders still waiting for payment, and unpaid online orders the admin cancelled. */
export const ADMIN_VISIBLE: Prisma.OrderWhereInput = {
  OR: [
    { paymentMethod: { not: 'ONLINE' } },
    { paymentStatus: { in: ['PAID', 'REFUNDED'] } },
    { paymentMethod: 'ONLINE', paymentStatus: 'PENDING', status: 'PENDING' },
    // an online order the admin cancelled before it was paid (an abandoned payment is marked FAILED instead and stays hidden)
    { paymentMethod: 'ONLINE', paymentStatus: 'PENDING', status: 'CANCELLED' },
  ],
};

const istDateString = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
const asDate = (s: string) => new Date(`${s}T00:00:00.000Z`);

/** Read side of orders. Writes live in the placement / lifecycle services. */
@Injectable()
export class OrderQueryService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly driverHubs: DriverHubsService,
  ) {}

  // =====================================================================
  // Customer
  // =====================================================================

  async listForCustomer(userId: string, skip: number, take: number, status?: OrderStatus) {
    const where: Prisma.OrderWhereInput = { userId, ...(status ? { status } : {}) };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({ where, include: ORDER_INCLUDE, orderBy: { createdAt: 'desc' }, skip, take }),
      this.prisma.order.count({ where }),
    ]);
    return { items, total };
  }

  /** Delivered orders this customer placed before `before` (the admin order page: "N previous orders"). */
  countDeliveredBefore(userId: string, before: Date) {
    return this.prisma.order.count({ where: { userId, status: 'DELIVERED', createdAt: { lt: before } } });
  }

  /**
   * What the shop earned from this customer: the profit of every delivered order PLUS the delivery charge they paid
   * (the stored order profit leaves the delivery charge out). Shown as "Revenue" on the customer page.
   */
  async deliveredProfit(userId: string): Promise<number> {
    const r = await this.prisma.order.aggregate({ where: { userId, status: 'DELIVERED' }, _sum: { totalProfit: true, deliveryCharge: true } });
    return toMoney(Number(r._sum.totalProfit ?? 0) + Number(r._sum.deliveryCharge ?? 0));
  }

  async getForCustomer(userId: string, id: string): Promise<OrderWithRelations> {
    const order = await this.prisma.order.findFirst({ where: { id, userId }, include: ORDER_INCLUDE });
    if (!order) throw ApiException.notFound('Order');
    return order;
  }

  // =====================================================================
  // Admin
  // =====================================================================

  /** The filters of the admin list as one where clause (`withStatus` false = leave the status out, for the counts) */
  private adminWhere(f: Omit<AdminOrderFilter, 'skip' | 'take'>, withStatus = true): Prisma.OrderWhereInput {
    const and: Prisma.OrderWhereInput[] = [ADMIN_VISIBLE];
    const range = istRange(f.startDate && f.endDate ? 'custom' : f.period, f.startDate, f.endDate);
    if (range) and.push(this.statusAwareDate(range));
    if (f.q) {
      const q = f.q.trim();
      and.push({
        OR: [
          { id: { contains: q, mode: 'insensitive' } },
          { user: { phone: { contains: q } } },
          { user: { name: { contains: q, mode: 'insensitive' } } },
        ],
      });
    }
    if (f.paymentPending === true) and.push({ status: 'PENDING', paymentMethod: 'ONLINE', paymentStatus: 'PENDING' });
    if (f.paymentPending === false) and.push({ NOT: { status: 'PENDING', paymentMethod: 'ONLINE', paymentStatus: 'PENDING' } });
    if (f.upcoming) and.push({ deliveryDate: { gte: asDate(istDateString(new Date(Date.now() + 24 * 3600_000))) } });
    return {
      AND: and,
      ...(withStatus ? (f.statuses?.length ? { status: { in: f.statuses } } : f.status ? { status: f.status } : {}) : {}),
      ...(f.hubId ? { hubId: hubIs(f.hubId) } : {}),
      ...(f.driverId ? { driverId: f.driverId } : {}),
    };
  }

  async listForAdmin(f: AdminOrderFilter) {
    const where = this.adminWhere(f);
    const [items, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({
        where,
        include: ORDER_INCLUDE,
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }],
        skip: f.skip,
        take: f.take,
      }),
      this.prisma.order.count({ where }),
    ]);
    return { items, total };
  }

  /**
   * Numbers for the status chips of the admin list: how many orders per status (and per hub) match the date range,
   * search and hub - whatever the status or tab. Online orders waiting for payment are counted on their own.
   */
  async adminCounts(f: Omit<AdminOrderFilter, 'skip' | 'take' | 'statuses' | 'status'>) {
    const base = this.adminWhere({ ...f, hubId: undefined, paymentPending: undefined, upcoming: undefined }, false);
    const withHub = this.adminWhere({ ...f, paymentPending: undefined, upcoming: undefined }, false);
    const payWhere = (extra: Prisma.OrderWhereInput): Prisma.OrderWhereInput => ({ AND: [withHub, extra] });
    const [byStatus, paymentPending, upcoming, byHub] = await this.prisma.$transaction([
      this.prisma.order.groupBy({ by: ['status'], where: withHub, _count: { _all: true }, orderBy: { status: 'asc' } }),
      this.prisma.order.count({ where: payWhere({ status: 'PENDING', paymentMethod: 'ONLINE', paymentStatus: 'PENDING' }) }),
      this.prisma.order.count({
        where: payWhere({
          status: { notIn: ['DELIVERED', 'FAILED', 'CANCELLED'] },
          deliveryDate: { gte: asDate(istDateString(new Date(Date.now() + 24 * 3600_000))) },
        }),
      }),
      this.prisma.order.groupBy({ by: ['hubId'], where: base, _count: { _all: true }, orderBy: { hubId: 'asc' } }),
    ]);
    const hubs = await this.prisma.hub.findMany({ where: { id: { in: byHub.map((h) => h.hubId).filter((x): x is number => x != null) } }, select: { id: true, name: true } });
    const counts: Record<string, number> = {};
    for (const r of byStatus) counts[r.status] = (r._count as { _all: number })._all;
    // a waiting online order is PENDING in the database but is shown (and counted) apart from real pending orders
    counts.PENDING = Math.max(0, (counts.PENDING ?? 0) - paymentPending);
    return {
      counts,
      paymentPending,
      upcoming,
      hubs: byHub
        .filter((h) => h.hubId != null)
        .map((h) => ({ id: h.hubId as number, name: hubs.find((x) => x.id === h.hubId)?.name ?? `Hub ${h.hubId}`, count: (h._count as { _all: number })._all })),
    };
  }

  async getForAdmin(id: string): Promise<OrderWithRelations> {
    const order = await this.prisma.order.findUnique({ where: { id }, include: ORDER_INCLUDE });
    if (!order) throw ApiException.notFound('Order');
    return order;
  }

  /**
   * Delivered orders count on the day they were delivered, cancelled ones on the day they were cancelled,
   * everything else on the day it was booked or scheduled for.
   */
  statusAwareDate(range: DateRange): Prisma.OrderWhereInput {
    const instant: Prisma.DateTimeFilter = range.end ? { gte: range.start, lt: range.end } : { gte: range.start };
    const day: Prisma.DateTimeFilter = range.end
      ? { gte: asDate(istDateString(range.start)), lt: asDate(istDateString(range.end)) }
      : { gte: asDate(istDateString(range.start)) };
    const bookedOrScheduled: Prisma.OrderWhereInput = { OR: [{ createdAt: instant }, { deliveryDate: day }] };
    return {
      OR: [
        { status: 'DELIVERED', OR: [{ deliveredAt: instant }, { deliveredAt: null, ...bookedOrScheduled }] },
        { status: 'CANCELLED', updatedAt: instant },
        { status: { notIn: ['DELIVERED', 'CANCELLED'] }, ...bookedOrScheduled },
      ],
    };
  }

  async dashboard(period: string | undefined, startDate?: string, endDate?: string, hubId?: HubIds) {
    const range = istRange(period, startDate, endDate);
    // one hub only (super admin), or all of them
    const visible: Prisma.OrderWhereInput = hubId != null ? { AND: [ADMIN_VISIBLE, { hubId: hubIs(hubId) }] } : ADMIN_VISIBLE;
    const instant = (r: DateRange): Prisma.DateTimeFilter => (r.end ? { gte: r.start, lt: r.end } : { gte: r.start });

    const deliveredWhere: Prisma.OrderWhereInput = {
      AND: [visible, { status: 'DELIVERED' }, ...(range ? [{ OR: [{ deliveredAt: instant(range) }, { deliveredAt: null, createdAt: instant(range) }] }] : [])],
    };
    const totalWhere: Prisma.OrderWhereInput = { AND: [visible, ...(range ? [this.statusAwareDate(range)] : [])] };
    const tomorrow = new Date(Date.now() + (5.5 + 24) * 3600_000).toISOString().slice(0, 10);

    const [delivered, total, pending, active, cancelled, upcoming, recent] = await Promise.all([
      this.prisma.order.aggregate({
        where: deliveredWhere,
        _sum: { totalAmount: true, totalProfit: true, deliveryCharge: true },
        _count: { _all: true },
      }),
      this.prisma.order.count({ where: totalWhere }),
      this.prisma.order.count({ where: { AND: [visible, { status: 'PENDING' }] } }),
      this.prisma.order.count({ where: { AND: [visible, { status: { in: ACTIVE_DELIVERY_STATUSES } }] } }),
      this.prisma.order.count({
        where: { AND: [visible, { status: 'CANCELLED' }, ...(range ? [{ updatedAt: instant(range) }] : [])] },
      }),
      this.prisma.order.count({
        where: { AND: [visible, { status: { in: OPEN_STATUSES } }, { deliveryDate: { gte: asDate(tomorrow) } }] },
      }),
      this.prisma.order.findMany({ where: totalWhere, include: ORDER_INCLUDE, orderBy: { createdAt: 'desc' }, take: 5 }),
    ]);

    return {
      revenue: {
        grossSales: Number(delivered._sum.totalAmount ?? 0),
        netProfit: Number(delivered._sum.totalProfit ?? 0),
        totalDeliveryFees: Number(delivered._sum.deliveryCharge ?? 0),
      },
      orders: { total, pending, active, completed: delivered._count._all, cancelled, upcoming },
      recent,
    };
  }

  /** Nearby open orders and drivers who could take this one along (same area, not yet on the road). */
  async assignmentSuggestions(orderId: string, radiusKm = 5) {
    const target = await this.getForAdmin(orderId);
    if (target.addressLatitude == null || target.addressLongitude == null) {
      throw ApiException.badRequest('NO_COORDINATES', 'This order has no coordinates, so nearby suggestions are unavailable.');
    }
    const lat = Number(target.addressLatitude);
    const lng = Number(target.addressLongitude);

    const [others, busy, drivers] = await Promise.all([
      this.prisma.order.findMany({
        where: { status: { in: ['CONFIRMED', 'ASSIGNED', 'PICKED'] }, id: { not: orderId }, addressLatitude: { not: null } },
        include: { driver: { select: { id: true, name: true, phone: true } } },
      }),
      this.prisma.order.findMany({ where: { status: 'OUT_FOR_DELIVERY', driverId: { not: null } }, select: { driverId: true }, distinct: ['driverId'] }),
      this.prisma.user.findMany({ where: { role: 'DRIVER', isActive: true, OR: [{ driverProfile: null }, { driverProfile: { status: 'APPROVED' } }] }, select: { id: true, name: true, phone: true } }),
    ]);
    const busyIds = new Set(busy.map((b) => b.driverId));
    // only drivers who work for this order's hub today (drivers with no hub set stay available)
    const hubInfo = await this.driverHubs.resolve(drivers.map((d) => d.id));
    const freeDrivers = drivers.filter((d) => {
      const hub = hubInfo.get(d.id)?.effectiveHubId ?? null;
      return hub == null || target.hubId == null || hub === target.hubId;
    });

    const nearbyUnassignedOrders: Array<{ orderId: string; distanceKm: number; address: string }> = [];
    const nearbyActiveDrivers: Array<{ driver: { id: string; name: string | null; phone: string | null }; distanceKm: number; activeOrderId: string }> = [];
    const seen = new Set<string>();

    for (const o of others) {
      const d = distanceKm(lat, lng, Number(o.addressLatitude), Number(o.addressLongitude));
      if (d > radiusKm) continue;
      const rounded = Math.round(d * 100) / 100;
      if (o.status === 'CONFIRMED') {
        nearbyUnassignedOrders.push({ orderId: o.id, distanceKm: rounded, address: `${o.addressStreet}, ${o.addressCity}` });
      } else if (o.driver && !busyIds.has(o.driver.id) && !seen.has(o.driver.id)) {
        seen.add(o.driver.id);
        nearbyActiveDrivers.push({ driver: o.driver, distanceKm: rounded, activeOrderId: o.id });
      }
    }
    nearbyUnassignedOrders.sort((a, b) => a.distanceKm - b.distanceKm);
    nearbyActiveDrivers.sort((a, b) => a.distanceKm - b.distanceKm);

    return {
      nearbyUnassignedOrders,
      nearbyActiveDrivers,
      freeDrivers: freeDrivers.filter((d) => !busyIds.has(d.id)),
    };
  }

  // =====================================================================
  // Driver
  // =====================================================================

  activeForDriver(driverId: string) {
    return this.prisma.order.findMany({
      where: { driverId, status: { in: ACTIVE_DELIVERY_STATUSES } },
      include: ORDER_INCLUDE,
      orderBy: { createdAt: 'asc' },
    });
  }

  async completedForDriver(driverId: string, skip: number, take: number, from?: string) {
    // `from`: only what finished on or after that day (India time), so "today" is one small request instead of paging back
    const where: Prisma.OrderWhereInput = { driverId, status: { in: ['DELIVERED', 'FAILED'] }, ...(from ? { updatedAt: { gte: new Date(`${from}T00:00:00+05:30`) } } : {}) };
    const [items, total] = await this.prisma.$transaction([
      this.prisma.order.findMany({ where, include: ORDER_INCLUDE, orderBy: { updatedAt: 'desc' }, skip, take }),
      this.prisma.order.count({ where }),
    ]);
    return { items, total };
  }

  async getForDriver(driverId: string, id: string): Promise<OrderWithRelations> {
    const order = await this.prisma.order.findFirst({ where: { id, driverId }, include: ORDER_INCLUDE });
    if (!order) throw ApiException.notFound('Order');
    return order;
  }

  /**
   * Sales by category for the admin's Category Analytics. Delivered orders count in the period they were delivered,
   * cancelled ones in the period they were cancelled. An order with items in several categories counts once in each
   * category, so the overall distinct counts are returned too (the grand total must not add the categories up).
   */
  async categoryAnalytics(period: string | undefined, startDate?: string, endDate?: string, hubId?: HubIds) {
    const range = istRange(period, startDate, endDate);
    const inst = (r: DateRange): Prisma.DateTimeFilter => (r.end ? { gte: r.start, lt: r.end } : { gte: r.start });
    const orderWhere: Prisma.OrderWhereInput = range
      ? {
          OR: [
            { status: 'DELIVERED', deliveredAt: inst(range) },
            { status: 'DELIVERED', deliveredAt: null, createdAt: inst(range) },
            { status: 'CANCELLED', updatedAt: inst(range) },
          ],
        }
      : { status: { in: ['DELIVERED', 'CANCELLED'] } };

    const [categories, products, items] = await Promise.all([
      this.prisma.category.findMany({ where: { isActive: true }, orderBy: { sortOrder: 'asc' } }),
      this.prisma.product.findMany({ select: { categoryId: true, variants: { select: { inStock: true } } } }),
      this.prisma.orderItem.findMany({
        where: { order: hubId != null ? { AND: [orderWhere, { hubId: hubIs(hubId) }] } : orderWhere },
        select: {
          orderId: true, quantity: true, price: true, costPriceSnapshot: true,
          order: { select: { status: true } },
          product: { select: { categoryId: true } },
        },
      }),
    ]);

    const stats = new Map(categories.map((c) => [c.id, {
      id: c.id, name: c.name, image_url: c.imageUrl, imageUrl: c.imageUrl,
      grossSales: 0, netProfit: 0, cancelledRevenue: 0, inStockVariants: 0, totalVariants: 0,
      delivered: new Set<string>(), cancelled: new Set<string>(),
    }]));
    for (const p of products) {
      const st = stats.get(p.categoryId);
      if (!st) continue;
      for (const v of p.variants) { st.totalVariants++; if (v.inStock) st.inStockVariants++; }
    }
    const overallDelivered = new Set<string>();
    const overallCancelled = new Set<string>();
    for (const it of items) {
      const st = stats.get(it.product?.categoryId);
      if (!st) continue;
      const qty = it.quantity || 1;
      const line = Number(it.price) * qty;
      if (it.order.status === 'DELIVERED') {
        st.grossSales += line;
        st.netProfit += line - Number(it.costPriceSnapshot ?? 0) * qty;
        st.delivered.add(it.orderId);
        overallDelivered.add(it.orderId);
      } else if (it.order.status === 'CANCELLED') {
        st.cancelledRevenue += line;
        st.cancelled.add(it.orderId);
        overallCancelled.add(it.orderId);
      }
    }
    return [...stats.values()].map(({ delivered, cancelled, ...st }) => ({
      ...st,
      totalRevenue: st.grossSales,
      totalOrdersCount: delivered.size,
      cancelledOrdersCount: cancelled.size,
      overallTotalOrdersCount: overallDelivered.size,
      overallCancelledOrdersCount: overallCancelled.size,
    }));
  }

  /** Lifetime numbers for the admin's driver list / page: orders on the road now and orders delivered. */
  async driverCounts(driverIds: string[]): Promise<Map<string, { active: number; completed: number }>> {
    const out = new Map<string, { active: number; completed: number }>(driverIds.map((id) => [id, { active: 0, completed: 0 }]));
    if (!driverIds.length) return out;
    const rows = await this.prisma.order.groupBy({
      by: ['driverId', 'status'],
      where: { driverId: { in: driverIds }, status: { in: [...ACTIVE_DELIVERY_STATUSES, 'DELIVERED'] } },
      _count: { _all: true },
    });
    for (const r of rows) {
      const c = out.get(r.driverId!);
      if (!c) continue;
      if (r.status === 'DELIVERED') c.completed += r._count._all;
      else c.active += r._count._all;
    }
    return out;
  }

  async driverStats(driverId: string) {
    const today = startOfIstDay();
    const weekStart = new Date(today.getTime() - 6 * 86_400_000);

    const [todayByStatus, deliveredWeek] = await Promise.all([
      this.prisma.order.groupBy({
        by: ['status'],
        where: { driverId, updatedAt: { gte: today } },
        _count: { _all: true },
      }),
      this.prisma.order.findMany({
        where: { driverId, status: 'DELIVERED', deliveredAt: { gte: weekStart } },
        select: { deliveredAt: true },
      }),
    ]);
    const count = (s: OrderStatus) => todayByStatus.find((r) => r.status === s)?._count._all ?? 0;

    const dayKey = (d: Date) => new Date(d.getTime() + 330 * 60_000).toISOString().slice(0, 10);
    const perDay = new Map<string, number>();
    for (const o of deliveredWeek) {
      const k = dayKey(o.deliveredAt!);
      perDay.set(k, (perDay.get(k) ?? 0) + 1);
    }
    const weekly = Array.from({ length: 7 }, (_, i) => {
      const d = new Date(today.getTime() + (i - 6) * 86_400_000);
      const key = dayKey(new Date(d.getTime() + 1000));
      return {
        date: key,
        day: new Date(`${key}T00:00:00Z`).toLocaleDateString('en-US', { weekday: 'short', timeZone: 'UTC' }),
        count: perDay.get(key) ?? 0,
      };
    });

    return {
      today: {
        assigned: count('ASSIGNED'),
        picked: count('PICKED'),
        outForDelivery: count('OUT_FOR_DELIVERY'),
        delivered: count('DELIVERED'),
      },
      weekly,
    };
  }
}
