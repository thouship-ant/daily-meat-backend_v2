import 'reflect-metadata';
// ships as ES modules, which jest cannot load; nothing here sends a push
jest.mock('expo-server-sdk', () => ({ Expo: class {} }));

import { SellerBillsService } from '../../modules/catalog/seller-bills.service';
import { AdminContactController, AdminSellerBillsController } from './admin-store.controller';

const spyPrisma = () => {
  const findMany = jest.fn().mockResolvedValue([]);
  return { findMany, prisma: { contactMessage: { findMany }, sellerBill: { findMany } } as any };
};
const billsWith = (prisma: any, hubIds: number[]) =>
  new AdminSellerBillsController(new SellerBillsService(prisma), { listActive: async () => hubIds.map((id) => ({ id })) } as any);

describe('records saved without a hub', () => {
  it('shows website contact messages (they never carry a hub) to an Admin of a hub', async () => {
    const { findMany, prisma } = spyPrisma();
    await new AdminContactController(prisma).list({ hubId: 1 });
    expect(findMany.mock.calls[0][0].where).toEqual({ OR: [{ hubId: 1 }, { hubId: null }] });
  });

  it('shows unassigned supplier bills when there is only one hub', async () => {
    const { findMany, prisma } = spyPrisma();
    await billsWith(prisma, [1]).list({ hubId: 1 });
    expect(findMany.mock.calls[0][0].where).toEqual({ OR: [{ hubId: 1 }, { hubId: null }] });
  });

  it('keeps supplier bills to the hub when there are several hubs, and unfiltered for all hubs', async () => {
    const { findMany, prisma } = spyPrisma();
    await billsWith(prisma, [1, 2]).list({ hubId: 1 });
    await billsWith(prisma, [1, 2]).list({});
    expect(findMany.mock.calls[0][0].where).toEqual({ hubId: 1 });
    expect(findMany.mock.calls[1][0].where).toEqual({});
  });
});
