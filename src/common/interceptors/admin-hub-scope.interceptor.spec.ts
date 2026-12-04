import 'reflect-metadata';
import { ValidationPipe } from '@nestjs/common';
import { of } from 'rxjs';
import { AdminCatalogController } from '../../api/admin/admin-catalog.controller';
import { AdminOrdersController } from '../../api/admin/admin-operations.controller';
import { CatalogKindQueryDto, ProductsQueryDto, AdminOrdersQueryDto } from '../../api/admin/dto/admin.dto';
import { AdminHubScopeInterceptor } from './admin-hub-scope.interceptor';

// ships as ES modules, which jest cannot load; nothing here sends a push
jest.mock('expo-server-sdk', () => ({ Expo: class {} }));

const hubsStub: any = { listActive: async () => [] };
const run = (user: any, req: any) => {
  const request = { user, ...req };
  const ctx: any = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => request }) };
  new AdminHubScopeInterceptor(hubsStub).intercept(ctx, { handle: () => of(null) });
  return request;
};

// Express 5: req.query is a getter on the prototype, not assignable
const express5Query = (q: Record<string, string>) => {
  const proto = { get query() { return q; } };
  return Object.create(proto);
};

describe('AdminHubScopeInterceptor', () => {
  const admin = { id: 'a', role: 'ADMIN', hubId: 3 };

  it('forces the hub of an Admin onto admin requests, even when the app asks for another hub or none', () => {
    const r = Object.assign(express5Query({ hubId: '9', page: '1' }), { user: admin, method: 'GET', originalUrl: '/api/admin/orders?hubId=9' });
    new AdminHubScopeInterceptor(hubsStub).intercept({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => r }) } as any, { handle: () => of(null) });
    expect(r.query).toEqual({ hubId: '3', page: '1' });

    const none = Object.assign(express5Query({}), { user: admin, method: 'GET', originalUrl: '/api/admin/dashboard' });
    new AdminHubScopeInterceptor(hubsStub).intercept({ getType: () => 'http', switchToHttp: () => ({ getRequest: () => none }) } as any, { handle: () => of(null) });
    expect(none.query.hubId).toBe('3');
  });

  it('sets the hub of a body that carries one (a bill / plan is for the admin\'s hub)', () => {
    const r = run(admin, { method: 'POST', originalUrl: '/api/admin/supplier-bills', query: {}, body: { hubId: 9, name: 'x' } });
    expect(r.body.hubId).toBe(3);
  });

  it('never limits a Super Admin (even one with a hub); leaves an Admin with no hub (and no single hub to fall back on) and non-admin requests alone', () => {
    expect(run({ id: 's', role: 'SUPERADMIN', hubId: 3 }, { method: 'GET', originalUrl: '/api/admin/orders', query: { hubId: '9' } }).query.hubId).toBe('9');
    expect(run({ id: 's', role: 'SUPERADMIN', hubId: null }, { method: 'GET', originalUrl: '/api/admin/orders', query: { hubId: '9' } }).query.hubId).toBe('9');
    expect(run({ id: 'a', role: 'ADMIN', hubId: null }, { method: 'GET', originalUrl: '/api/admin/orders', query: {} }).query.hubId).toBeUndefined();
    expect(run(admin, { method: 'GET', originalUrl: '/api/customer/orders', query: {} }).query.hubId).toBeUndefined();
  });

  // the interceptor runs before the validation pipe, which refuses query fields a DTO does not declare
  const validated = async (controller: any, method: string, dto: any, url: string) => {
    const r: any = { user: admin, method: 'GET', originalUrl: url, query: { kind: 'MEAT' } };
    if (dto === AdminOrdersQueryDto) r.query = {};
    const ctx: any = { getType: () => 'http', switchToHttp: () => ({ getRequest: () => r }), getClass: () => controller, getHandler: () => controller.prototype[method] };
    new AdminHubScopeInterceptor(hubsStub).intercept(ctx, { handle: () => of(null) });
    return new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }).transform(r.query, { type: 'query', metatype: dto });
  };

  it('does not add hubId to lists that are not per hub (they were refused with 400)', async () => {
    await expect(validated(AdminCatalogController, 'categories', CatalogKindQueryDto, '/api/v1/admin/catalog/categories')).resolves.toBeDefined();
    await expect(validated(AdminCatalogController, 'products', ProductsQueryDto, '/api/v1/admin/catalog/products')).resolves.toBeDefined();
  });

  it('still forces the hub on a real route whose query takes hubId', async () => {
    await expect(validated(AdminOrdersController, 'list', AdminOrdersQueryDto, '/api/v1/admin/orders')).resolves.toHaveProperty('hubId');
  });

  it('does not touch staff / driver / hub endpoints, where hubId is the hub a person works for', () => {
    const r = run(admin, { method: 'PATCH', originalUrl: '/api/admin/staff/abc', query: {}, body: { hubId: 9 } });
    expect(r.body.hubId).toBe(9);
    expect(r.query.hubId).toBeUndefined();
  });
});
