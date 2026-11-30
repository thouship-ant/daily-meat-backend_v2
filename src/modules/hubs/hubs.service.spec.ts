import { HubsService, HubView } from './hubs.service';

const hub = (over: Partial<HubView> = {}): HubView =>
  ({
    id: 1,
    latitude: 13.0827,
    longitude: 80.2707,
    deliverablePincodes: [],
    distanceTiers: [],
    minOrderForFreeDelivery: 500,
    deliveryFeeAmount: 40,
    freeDeliveryDistanceKm: 5,
    distanceDeliveryFeeAmount: 60,
    deliveryFeeStrategy: 'amount',
    storeStartTime: '09:00',
    storeCloseTime: '22:00',
    ...over,
  }) as HubView;

// the fee/hours rules are pure, so no DB or cache is needed
const svc = new HubsService(null as any, null as any);

describe('HubsService rules', () => {
  it('flat strategy: free above the threshold', () => {
    expect(svc.calculateDeliveryFee(hub(), { subtotal: 499.99 })).toBe(40);
    expect(svc.calculateDeliveryFee(hub(), { subtotal: 500 })).toBe(0);
  });

  it('distance strategy: free inside the radius, paid outside', () => {
    const h = hub({ deliveryFeeStrategy: 'distance' });
    expect(svc.calculateDeliveryFee(h, { subtotal: 100, latitude: 13.0827, longitude: 80.2707 })).toBe(0);
    expect(svc.calculateDeliveryFee(h, { subtotal: 100, latitude: 13.2, longitude: 80.4 })).toBe(60);
  });

  it('distance strategy: uses tiers when configured', () => {
    const h = hub({
      deliveryFeeStrategy: 'distance',
      distanceTiers: [
        { upToKm: 3, fee: 20 },
        { upToKm: 10, fee: 50 },
      ],
    });
    expect(svc.calculateDeliveryFee(h, { subtotal: 100, latitude: 13.1, longitude: 80.28 })).toBe(20); // ~2.5 km
    expect(svc.calculateDeliveryFee(h, { subtotal: 100, latitude: 13.15, longitude: 80.3 })).toBe(50); // ~8 km
  });

  it('distance + order value: the fee follows the band and the basket (0-4 / 4-8 / 8-12 km)', () => {
    const h = hub({
      deliveryFeeStrategy: 'distance',
      distanceTiers: [
        { fromKm: 0, upToKm: 4, fee: 40, midFee: 25, freeFrom: 599 },
        { fromKm: 4, upToKm: 8, fee: 60, midFee: 40, freeFrom: 899 },
        { fromKm: 8, upToKm: 12, fee: 80, midFee: 60, freeFrom: 1299 },
      ],
    });
    const at = (subtotal: number, latitude: number, longitude: number) => svc.calculateDeliveryFee(h, { subtotal, latitude, longitude });
    // ~2.5 km
    expect(at(298, 13.1, 80.28)).toBe(40);
    expect(at(299, 13.1, 80.28)).toBe(25);
    expect(at(598, 13.1, 80.28)).toBe(25);
    expect(at(599, 13.1, 80.28)).toBe(0);
    // ~6.7 km
    expect(at(250, 13.14, 80.29)).toBe(60);
    expect(at(500, 13.14, 80.29)).toBe(40);
    expect(at(899, 13.14, 80.29)).toBe(0);
    // ~10.6 km
    expect(at(100, 13.17, 80.31)).toBe(80);
    expect(at(1000, 13.17, 80.31)).toBe(60);
    expect(at(1299, 13.17, 80.31)).toBe(0);
  });

  it('early-order discount: Rs. off the delivery fee by order value, only before the cut-off time', () => {
    const h = hub({ deliveryFeeStrategy: 'distance', earlyCutoffTime: '06:00', earlyDiscountTiers: [{ minOrder: 299, off: 10 }, { minOrder: 599, off: 20 }] });
    const off = (subtotal: number, deliveryFee: number, minutesNow: number) => svc.earlyDiscount(h, { subtotal, deliveryFee, minutesNow });
    expect(off(400, 40, 5 * 60)).toBe(10);
    expect(off(700, 40, 5 * 60 + 59)).toBe(20);
    expect(off(250, 40, 5 * 60)).toBe(0); // below the first tier
    expect(off(700, 15, 5 * 60)).toBe(15); // never more than the fee
    expect(off(700, 0, 5 * 60)).toBe(0); // free delivery: nothing to take off
    expect(off(700, 40, 6 * 60)).toBe(0); // at / after the cut-off
    expect(svc.earlyDiscount(h, { subtotal: 700, deliveryFee: 40, minutesNow: 12 * 60, daysAhead: 1 })).toBe(20); // for tomorrow: placed before the cut-off on that day
    expect(svc.earlyDiscount({ ...h, deliveryFeeStrategy: 'amount' }, { subtotal: 700, deliveryFee: 40, minutesNow: 60 })).toBe(0); // a flat-fee hub: no early discount
    expect(svc.earlyDiscount(hub({ earlyDiscountTiers: [] }), { subtotal: 700, deliveryFee: 40, minutesNow: 60 })).toBe(0);
  });

  it('opening hours include a 10 minute grace after closing', () => {
    expect(svc.isOpenNow(hub(), 8 * 60 + 59)).toBe(false);
    expect(svc.isOpenNow(hub(), 9 * 60)).toBe(true);
    expect(svc.isOpenNow(hub(), 22 * 60 + 10)).toBe(true);
    expect(svc.isOpenNow(hub(), 22 * 60 + 11)).toBe(false);
  });
});

describe('HubsService.customerScope', () => {
  const withHub = (pins: string[]) =>
    new HubsService({ hub: { findUnique: async () => ({ id: 1, deliverablePincodes: JSON.stringify(pins), distanceTiers: '[]' }) } } as any, null as any);

  it('is everyone when no hub is chosen', async () => {
    expect(await withHub([]).customerScope(undefined)).toBeUndefined();
  });

  it("matches the hub's pincodes on the delivery address, or on the first-login pincode when there is no address", async () => {
    expect(await withHub(['620005', '620001']).customerScope(1)).toEqual({
      OR: [
        { addresses: { some: { pincode: { in: ['620005', '620001'] } } } },
        { addresses: { none: {} }, signupPincode: { in: ['620005', '620001'] } },
      ],
    });
  });

  it('is nobody for a hub with no pincodes', async () => {
    expect(await withHub([]).customerScope(1)).toEqual({ id: { in: [] } });
  });
});
