import { Injectable, Logger } from '@nestjs/common';
import { OrderStatus, Prisma } from '@prisma/client';
import { toMoney } from '../../common/utils/money';
import { PrismaService } from '../../infrastructure/prisma/prisma.service';

const OPEN_STATUSES: OrderStatus[] = ['PENDING', 'CONFIRMED', 'ASSIGNED', 'PICKED', 'OUT_FOR_DELIVERY'];

/** Only orders whose money has not moved: Cash on Delivery, unpaid, no online payment ever started, not finished. */
const REPRICEABLE: Prisma.OrderWhereInput = {
  status: { in: OPEN_STATUSES },
  paymentMethod: 'COD',
  paymentStatus: 'PENDING',
  // an online payment that was started is open at the gateway for the old amount
  cfOrderId: null,
  gatewayOrderId: null,
};

/**
 * Passes a price drop on to open orders: when a variant now costs less than what an order was placed at, the order is
 * lowered to the current price and remembers the old one. A price rise never changes an order. The delivery fee,
 * packaging charge and coupon discount agreed at checkout stay as they are, so the total can only go down.
 */
@Injectable()
export class OrderRepriceService {
  private readonly logger = new Logger(OrderRepriceService.name);

  constructor(private readonly prisma: PrismaService) {}

  /** Returns the ids of the orders that were lowered. */
  async applyPriceDrop(variantId: string): Promise<string[]> {
    const variant = await this.prisma.productVariant.findUnique({ where: { id: variantId } });
    if (!variant) return [];
    const unit = toMoney(variant.discountedPrice || variant.price);
    if (unit <= 0) return [];

    const orders = await this.prisma.order.findMany({
      where: { ...REPRICEABLE, items: { some: { variantId, price: { gt: unit } } } },
      select: { id: true },
    });
    const changed: string[] = [];
    for (const { id } of orders) {
      try {
        if (await this.lower(id, variantId, unit)) changed.push(id);
      } catch (e) {
        this.logger.warn(`Could not apply the new price to order ${id}: ${(e as Error).message}`);
      }
    }
    if (changed.length) this.logger.log(`Price drop of variant ${variantId} applied to ${changed.join(', ')}`);
    return changed;
  }

  private lower(orderId: string, variantId: string, unit: number): Promise<boolean> {
    return this.prisma.$transaction(async (tx) => {
      const order = await tx.order.findFirst({ where: { ...REPRICEABLE, id: orderId }, include: { items: true } });
      if (!order) return false;
      const lines = order.items.filter((i) => i.variantId === variantId && Number(i.price) > unit);
      const off = toMoney(lines.reduce((sum, i) => sum + (Number(i.price) - unit) * i.quantity, 0));
      if (off <= 0) return false;

      const total = Number(order.totalAmount);
      const newTotal = toMoney(Math.max(0, total - off));
      // matched on the old total too: if anything changed the order meanwhile, nothing is written
      const { count } = await tx.order.updateMany({
        where: { ...REPRICEABLE, id: orderId, totalAmount: order.totalAmount },
        data: {
          originalTotalAmount: order.originalTotalAmount ?? order.totalAmount,
          totalAmount: newTotal,
          subtotalAmount: toMoney(Math.max(0, Number(order.subtotalAmount ?? 0) - off)),
          totalProfit: toMoney(Number(order.totalProfit ?? 0) - (total - newTotal)),
        },
      });
      if (!count) return false;
      for (const line of lines) {
        await tx.orderItem.update({ where: { id: line.id }, data: { originalPrice: line.originalPrice ?? line.price, price: unit } });
      }
      return true;
    });
  }
}
