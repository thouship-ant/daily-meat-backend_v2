import { OrderRepriceService } from './order-reprice.service';

const order = () => ({
  id: 'ODDM1',
  totalAmount: 660,
  originalTotalAmount: null,
  subtotalAmount: 590,
  totalProfit: 100,
  items: [
    { id: 'a', variantId: 'v1', quantity: 1, price: 240, originalPrice: null },
    { id: 'b', variantId: 'v2', quantity: 1, price: 350, originalPrice: null },
  ],
});

function setup(variant: { price: number; discountedPrice: number | null }, found = order()) {
  const tx = {
    order: { findFirst: jest.fn().mockResolvedValue(found), updateMany: jest.fn().mockResolvedValue({ count: 1 }) },
    orderItem: { update: jest.fn() },
  };
  const prisma = {
    productVariant: { findUnique: jest.fn().mockResolvedValue(variant) },
    order: { findMany: jest.fn().mockResolvedValue([{ id: found.id }]) },
    $transaction: (fn: any) => fn(tx),
  };
  return { service: new OrderRepriceService(prisma as any), prisma, tx };
}

describe('OrderRepriceService', () => {
  it('lowers an open order to the current price and keeps the old one', async () => {
    const { service, tx } = setup({ price: 240, discountedPrice: 210 });
    await expect(service.applyPriceDrop('v1')).resolves.toEqual(['ODDM1']);
    expect(tx.order.updateMany.mock.calls[0][0].data).toEqual({ originalTotalAmount: 660, totalAmount: 630, subtotalAmount: 560, totalProfit: 70 });
    expect(tx.orderItem.update).toHaveBeenCalledTimes(1);
    expect(tx.orderItem.update).toHaveBeenCalledWith({ where: { id: 'a' }, data: { originalPrice: 240, price: 210 } });
  });

  it('never raises the price of an order', async () => {
    const { service, tx } = setup({ price: 300, discountedPrice: null });
    await expect(service.applyPriceDrop('v1')).resolves.toEqual([]);
    expect(tx.order.updateMany).not.toHaveBeenCalled();
  });

  it('keeps the first price and total through a second drop', async () => {
    const found: any = order();
    found.originalTotalAmount = 690;
    found.items[0].originalPrice = 270;
    const { service, tx } = setup({ price: 200, discountedPrice: null }, found);
    await service.applyPriceDrop('v1');
    expect(tx.order.updateMany.mock.calls[0][0].data).toMatchObject({ originalTotalAmount: 690, totalAmount: 620 });
    expect(tx.orderItem.update).toHaveBeenCalledWith({ where: { id: 'a' }, data: { originalPrice: 270, price: 200 } });
  });

  it('only looks at unpaid Cash on Delivery orders that are still open', async () => {
    const { service, prisma } = setup({ price: 210, discountedPrice: null });
    await service.applyPriceDrop('v1');
    const { where } = prisma.order.findMany.mock.calls[0][0];
    expect(where).toMatchObject({ paymentMethod: 'COD', paymentStatus: 'PENDING', cfOrderId: null, gatewayOrderId: null });
    expect(where.status.in).not.toContain('DELIVERED');
    expect(where.status.in).not.toContain('CANCELLED');
  });
});
