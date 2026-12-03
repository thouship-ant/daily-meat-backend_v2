import { Injectable } from '@nestjs/common';
import { HubIds } from '../../common/hub-scope';
import { Hub, Prisma } from '@prisma/client';
import { ApiException } from '../../common/api-error';
import { toMoney } from '../../common/utils/money';
import { distanceKm } from '../../common/utils/geo';
import { CacheService } from '../../infrastructure/cache/cache.service';
import { PrismaService, Tx } from '../../infrastructure/prisma/prisma.service';

/**
 * One distance band. `fee` is the delivery fee for a small order. With `midFee` / `freeFrom` the fee also follows the order
 * value: below `midFrom` (default Rs. 299) it is `fee`, from `midFrom` up to `freeFrom` it is `midFee`, from `freeFrom` it is free.
 */
export interface DistanceTier {
  fromKm?: number;
  upToKm: number;
  fee: number;
  midFee?: number;
  midFrom?: number;
  freeFrom?: number;
}
export const DEFAULT_MID_FROM = 299;

/** A hub with its JSON-in-TEXT columns decoded. */
/** An order of at least `minOrder` placed early gets Rs. `off` taken off its delivery fee */
export interface EarlyDiscountTier {
  minOrder: number;
  off: number;
}

/** A hub with no pincode listed at all delivers everywhere; one whose pincodes are all switched off delivers nowhere. */
export const deliversEverywhere = (h: { deliverablePincodes: string[]; pausedPincodes: string[] }): boolean => !h.deliverablePincodes.length && !h.pausedPincodes.length;

export interface HubView extends Omit<Hub, 'deliverablePincodes' | 'pausedPincodes' | 'distanceTiers' | 'earlyDiscountTiers'> {
  deliverablePincodes: string[];
  /** switched off by the hub: kept in the list, not delivered to */
  pausedPincodes: string[];
  distanceTiers: DistanceTier[];
  earlyDiscountTiers: EarlyDiscountTier[];
}

export interface DeliveryFeeInput {
  subtotal: number;
  /** customer location; needed for the distance strategy */
  latitude?: number | null;
  longitude?: number | null;
}

const HUBS_CACHE_KEY = 'hubs:active';

/**
 * Hubs (a row of `shop_settings`): service area by pincode, opening hours, pause switch and delivery fee rules.
 * The delivery fee is calculated HERE (server side) - v1 trusted whatever fee the client sent.
 */
@Injectable()
export class HubsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly cache: CacheService,
  ) {}

  // ---------- decoding ----------

  decode(hub: Hub): HubView {
    return {
      ...hub,
      deliverablePincodes: parseJson<string[]>(hub.deliverablePincodes, []).map(String),
      pausedPincodes: parseJson<string[]>(hub.pausedPincodes, []).map(String),
      distanceTiers: normalizeTiers(parseJson<unknown[]>(hub.distanceTiers, [])),
      earlyDiscountTiers: normalizeEarlyTiers(parseJson<unknown[]>(hub.earlyDiscountTiers, [])),
    };
  }

  // ---------- lookups ----------

  async listActive(tx?: Tx): Promise<HubView[]> {
    if (tx) return (await tx.hub.findMany({ where: { isActive: true }, orderBy: { id: 'asc' } })).map((h) => this.decode(h));
    return this.cache.wrap(HUBS_CACHE_KEY, 60, async () =>
      (await this.prisma.hub.findMany({ where: { isActive: true }, orderBy: { id: 'asc' } })).map((h) => this.decode(h)),
    );
  }

  async listAll(): Promise<HubView[]> {
    return (await this.prisma.hub.findMany({ orderBy: { id: 'asc' } })).map((h) => this.decode(h));
  }

  async getById(id: number): Promise<HubView> {
    const hub = await this.prisma.hub.findUnique({ where: { id } });
    if (!hub) throw ApiException.notFound('Hub');
    return this.decode(hub);
  }

  /**
   * Customers of a hub = the customers whose pincode is one of the hub's deliverable pincodes: the pincode of a
   * saved delivery address, or - for a customer with no saved address yet - the pincode of the location where they
   * first opened the app. Worked out when asked, so a pincode added to the hub later brings its customers along
   * (and takes them away from the hub it moved from) with nothing to copy.
   * undefined when no hub is asked for (= all hubs). A hub with no pincodes has no customers.
   */
  async customerScope(scope?: HubIds | null): Promise<Prisma.UserWhereInput | undefined> {
    if (scope == null) return undefined;
    // several hubs (an Admin's "All hubs"): the customers of any of them
    if (Array.isArray(scope)) {
      const each = await Promise.all(scope.map((h) => this.customerScope(h)));
      if (each.some((x) => x === undefined)) return undefined;
      return { OR: each as Prisma.UserWhereInput[] };
    }
    const hubId = scope;
    const hub = await this.getById(hubId);
    const pins = hub.deliverablePincodes;
    if (!pins.length) return { id: { in: [] } };
    return {
      OR: [
        { addresses: { some: { pincode: { in: pins } } } },
        { addresses: { none: {} }, signupPincode: { in: pins } },
      ],
    };
  }

  /**
   * Customers inside ANY active hub's deliverable pincode list: a saved address in it, or - with no saved address - the
   * pincode they first opened the app in. A hub with an empty list delivers everywhere (no limit); no hub = nobody.
   */
  async deliverableScope(): Promise<Prisma.UserWhereInput | undefined> {
    const hubs = await this.listActive();
    if (!hubs.length) return { id: { in: [] } };
    if (hubs.some(deliversEverywhere)) return undefined;
    const pins = [...new Set(hubs.flatMap((h) => h.deliverablePincodes))];
    return {
      OR: [
        { addresses: { some: { pincode: { in: pins } } } },
        { addresses: { none: {} }, signupPincode: { in: pins } },
      ],
    };
  }

  /**
   * The hub a customer belongs to: the hub of their latest order, else the hub serving their saved address, else the
   * one serving the pincode they first opened the app in, else the default hub. Null only when there is no hub.
   */
  async hubForCustomer(userId: string): Promise<HubView | null> {
    const last = await this.prisma.order.findFirst({ where: { userId, hubId: { not: null } }, orderBy: { createdAt: 'desc' }, select: { hubId: true } });
    if (last?.hubId) {
      const hub = await this.prisma.hub.findUnique({ where: { id: last.hubId } });
      if (hub) return this.decode(hub);
    }
    const address = await this.prisma.address.findFirst({ where: { userId }, orderBy: { createdAt: 'asc' }, select: { pincode: true } });
    const user = await this.prisma.user.findUnique({ where: { id: userId }, select: { signupPincode: true } });
    for (const pin of [address?.pincode, user?.signupPincode]) {
      if (pin) {
        const hub = await this.findForPincode(pin);
        if (hub) return hub;
      }
    }
    return this.getDefault();
  }

  /** First active hub: used when nothing says which hub is meant (guests). */
  async getDefault(): Promise<HubView | null> {
    const active = await this.listActive();
    if (active[0]) return active[0];
    const any = await this.prisma.hub.findFirst({ orderBy: { id: 'asc' } });
    return any ? this.decode(any) : null;
  }

  /**
   * The active hub delivering to a pincode. A hub with an empty pincode list delivers everywhere, but is only
   * used when no other hub lists the pincode explicitly.
   */
  async findForPincode(pincode: string | null | undefined, tx?: Tx): Promise<HubView | null> {
    const pin = String(pincode ?? '').trim();
    const hubs = await this.listActive(tx);
    if (pin) {
      const listed = hubs.find((h) => h.deliverablePincodes.includes(pin));
      if (listed) return listed;
    }
    return hubs.find(deliversEverywhere) ?? null;
  }

  // ---------- rules ----------

  /** Is the store open right now (IST)? `closeGraceMinutes` allows last-minute orders after closing time. */
  isOpenNow(hub: HubView, minutesNow: number, closeGraceMinutes = 10): boolean {
    const open = toMinutes(hub.storeStartTime);
    const close = toMinutes(hub.storeCloseTime);
    if (open === null || close === null) return true;
    return minutesNow >= open && minutesNow <= close + closeGraceMinutes;
  }

  /**
   * Rs. off the delivery fee for an order placed before the hub's cut-off time on the delivery day (India time; an order for a later day is always before it): the biggest `off` among the tiers
   * the order value reaches, never more than the fee itself. Nothing when the hub has no tiers, or the fee is already free.
   */
  earlyDiscount(hub: HubView, input: { subtotal: number; deliveryFee: number; minutesNow: number; daysAhead?: number }): number {
    // only for a hub that charges delivery by distance
    if (hub.deliveryFeeStrategy !== 'distance' || input.deliveryFee <= 0 || !hub.earlyDiscountTiers.length) return 0;
    const cutoff = toMinutes(hub.earlyCutoffTime);
    // the cut-off is on the delivery day: an order for a later day is placed before it, whatever the time now
    if (cutoff === null || ((input.daysAhead ?? 0) <= 0 && input.minutesNow >= cutoff)) return 0;
    const tier = hub.earlyDiscountTiers.filter((t) => input.subtotal >= t.minOrder).sort((a, b) => b.minOrder - a.minOrder)[0];
    return tier ? Math.min(toMoney(tier.off), toMoney(input.deliveryFee)) : 0;
  }

  calculateDeliveryFee(hub: HubView, input: DeliveryFeeInput): number {
    const subtotal = toMoney(input.subtotal);

    if (hub.deliveryFeeStrategy === 'distance') {
      if (input.latitude == null || input.longitude == null) return toMoney(hub.distanceDeliveryFeeAmount);
      const km = distanceKm(input.latitude, input.longitude, hub.latitude, hub.longitude);
      if (hub.distanceTiers.length) {
        const sorted = [...hub.distanceTiers].sort((a, b) => a.upToKm - b.upToKm);
        // beyond the last band the last band's fees apply
        const tier = sorted.find((t) => km <= t.upToKm) ?? sorted[sorted.length - 1];
        if (tier.freeFrom != null && subtotal >= tier.freeFrom) return 0;
        if (tier.midFee != null && subtotal >= (tier.midFrom ?? DEFAULT_MID_FROM)) return toMoney(tier.midFee);
        return toMoney(tier.fee);
      }
      return km <= hub.freeDeliveryDistanceKm ? 0 : toMoney(hub.distanceDeliveryFeeAmount);
    }

    // default: flat fee, free above a basket threshold
    return subtotal >= hub.minOrderForFreeDelivery ? 0 : toMoney(hub.deliveryFeeAmount);
  }

  // ---------- admin writes ----------

  async create(data: HubWriteInput): Promise<HubView> {
    await this.assertNoPincodeConflict(null, data.deliverablePincodes);
    const hub = await this.prisma.hub.create({ data: this.encode(data) as Prisma.HubCreateInput });
    await this.invalidate();
    return this.decode(hub);
  }

  async update(id: number, data: HubWriteInput): Promise<HubView> {
    await this.getById(id);
    if (data.deliverablePincodes) await this.assertNoPincodeConflict(id, data.deliverablePincodes);
    const hub = await this.prisma.hub.update({ where: { id }, data: this.encode(data) });
    await this.invalidate();
    return this.decode(hub);
  }

  async remove(id: number): Promise<void> {
    const orders = await this.prisma.order.count({ where: { hubId: id } });
    if (orders > 0) {
      throw ApiException.conflict('This hub has orders. Deactivate it instead of deleting it.');
    }
    await this.prisma.hub.delete({ where: { id } });
    await this.invalidate();
  }

  async setAllPaused(paused: boolean, reason?: string): Promise<number> {
    const { count } = await this.prisma.hub.updateMany({
      data: { ordersPaused: paused, ...(reason !== undefined ? { pauseReason: reason } : {}) },
    });
    await this.invalidate();
    return count;
  }

  private invalidate() {
    return this.cache.del(HUBS_CACHE_KEY);
  }

  /** A pincode may belong to only one active hub. */
  private async assertNoPincodeConflict(hubId: number | null, pincodes?: string[]) {
    if (!pincodes?.length) return;
    const clean = cleanPincodes(pincodes);
    const others = await this.prisma.hub.findMany({ where: { isActive: true, ...(hubId ? { id: { not: hubId } } : {}) } });
    const conflicts: string[] = [];
    for (const o of others) {
      const taken = clean.filter((p) => parseJson<string[]>(o.deliverablePincodes, []).map(String).includes(p));
      if (taken.length) conflicts.push(`${taken.join(', ')} (already served by "${o.name}")`);
    }
    if (conflicts.length) throw ApiException.conflict(`Pincode conflict: ${conflicts.join('; ')}`);
  }

  private encode(data: HubWriteInput): Prisma.HubUpdateInput {
    const { deliverablePincodes, pausedPincodes, distanceTiers, earlyDiscountTiers, ...rest } = data;
    return {
      ...rest,
      ...(deliverablePincodes ? { deliverablePincodes: JSON.stringify(cleanPincodes(deliverablePincodes)) } : {}),
      ...(pausedPincodes ? { pausedPincodes: JSON.stringify(cleanPincodes(pausedPincodes)) } : {}),
      ...(distanceTiers ? { distanceTiers: JSON.stringify(distanceTiers) } : {}),
      ...(earlyDiscountTiers ? { earlyDiscountTiers: JSON.stringify(normalizeEarlyTiers(earlyDiscountTiers)) } : {}),
    };
  }
}

export interface HubWriteInput {
  name?: string;
  isActive?: boolean;
  latitude?: number;
  longitude?: number;
  deliveryRadiusKm?: number;
  deliverablePincodes?: string[];
  pausedPincodes?: string[];
  distanceTiers?: DistanceTier[];
  minOrderForFreeDelivery?: number;
  deliveryFeeAmount?: number;
  packagingChargeAmount?: number;
  earlyCutoffTime?: string;
  earlyDiscountTiers?: EarlyDiscountTier[];
  freeDeliveryDistanceKm?: number;
  distanceDeliveryFeeAmount?: number;
  deliveryFeeStrategy?: string;
  storeStartTime?: string;
  storeCloseTime?: string;
  ordersPaused?: boolean;
  pauseReason?: string;
}

// ---------- helpers ----------

function parseJson<T>(raw: string | null | undefined, fallback: T): T {
  if (!raw) return fallback;
  try {
    const v = JSON.parse(raw);
    return (v ?? fallback) as T;
  } catch {
    return fallback;
  }
}

const cleanPincodes = (list: unknown[]) => [...new Set((list ?? []).map((p) => String(p).trim()).filter(Boolean))];

function toMinutes(hhmm?: string | null): number | null {
  if (!hhmm) return null;
  const m = /^(\d{1,2}):(\d{2})$/.exec(hhmm.trim());
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
}

/** v1 stored tiers with loose keys; accept the common spellings and normalise. */
function normalizeTiers(raw: unknown[]): DistanceTier[] {
  return raw
    .map((t: any) => {
      const opt = (v: unknown) => (v === null || v === undefined || v === '' || !Number.isFinite(Number(v)) ? undefined : Number(v));
      const tier: DistanceTier = {
        upToKm: Number(t?.upToKm ?? t?.up_to_km ?? t?.max_km ?? t?.maxKm ?? t?.distance_km ?? t?.km),
        fee: Number(t?.fee ?? t?.amount ?? t?.charge ?? t?.price),
      };
      const fromKm = opt(t?.fromKm ?? t?.from_km ?? t?.min_km ?? t?.minKm);
      const midFee = opt(t?.midFee ?? t?.mid_fee);
      const midFrom = opt(t?.midFrom ?? t?.mid_from);
      const freeFrom = opt(t?.freeFrom ?? t?.free_from);
      if (fromKm !== undefined) tier.fromKm = fromKm;
      if (midFee !== undefined) tier.midFee = midFee;
      if (midFrom !== undefined) tier.midFrom = midFrom;
      if (freeFrom !== undefined) tier.freeFrom = freeFrom;
      return tier;
    })
    .filter((t) => Number.isFinite(t.upToKm) && Number.isFinite(t.fee));
}

function normalizeEarlyTiers(raw: unknown[]): EarlyDiscountTier[] {
  return (raw ?? [])
    .map((t: any) => ({ minOrder: Number(t?.minOrder ?? t?.min_order), off: Number(t?.off ?? t?.discount ?? t?.amount) }))
    .filter((t) => Number.isFinite(t.minOrder) && Number.isFinite(t.off) && t.minOrder >= 0 && t.off > 0)
    .sort((a, b) => a.minOrder - b.minOrder);
}
