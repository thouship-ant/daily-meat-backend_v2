import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { Observable } from 'rxjs';
import { AuthUser } from '../decorators';

/** Requests where `hubId` means something else (the hub a staff member works for): never rewritten */
const NOT_A_SCOPE = /\/(staff|users|drivers|hubs|settings)(\/|$|\?)/i;

/**
 * An Admin or Super Admin account that is tied to a hub (it has a hub set) sees that hub only. Every admin request that takes a `hubId` - the
 * dashboard, orders and counts, customers, support tickets, messages, supplier bills, marketing, reports - is forced to
 * the admin's own hub here, on the server, whatever the app sends (an app can ask for another hub or for "all"). The hub's
 * customers are those inside its deliverable pincodes (see HubsService.customerScope). An account with no hub set
 * is not limited: it chooses a hub, or none.
 */
@Injectable()
export class AdminHubScopeInterceptor implements NestInterceptor {
  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const user = req.user as AuthUser | undefined;
    if (!user || (user.role !== 'ADMIN' && user.role !== 'SUPERADMIN') || user.hubId == null) return next.handle();
    const url = String(req.originalUrl ?? req.url ?? '');
    if (!/\/admin\//i.test(url) || NOT_A_SCOPE.test(url.split('?')[0])) return next.handle();

    const hubId = String(user.hubId);
    // Express 5: `req.query` is a read-only getter, so it is replaced with an own property
    Object.defineProperty(req, 'query', { value: { ...req.query, hubId }, writable: true, configurable: true, enumerable: true });
    // a create / update for "this hub" (supplier bill, broadcast plan...) is for the admin's hub too
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body) && req.method !== 'GET' && 'hubId' in req.body) {
      req.body.hubId = user.hubId;
    }
    return next.handle();
  }
}
