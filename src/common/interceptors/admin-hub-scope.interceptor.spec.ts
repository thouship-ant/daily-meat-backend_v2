import { of } from 'rxjs';
import { AdminHubScopeInterceptor } from './admin-hub-scope.interceptor';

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

  it('does not touch staff / driver / hub endpoints, where hubId is the hub a person works for', () => {
    const r = run(admin, { method: 'PATCH', originalUrl: '/api/admin/staff/abc', query: {}, body: { hubId: 9 } });
    expect(r.body.hubId).toBe(9);
    expect(r.query.hubId).toBeUndefined();
  });
});
