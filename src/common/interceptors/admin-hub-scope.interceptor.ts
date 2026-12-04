import { CallHandler, ExecutionContext, Injectable, NestInterceptor } from '@nestjs/common';
import { ROUTE_ARGS_METADATA } from '@nestjs/common/constants';
import { RouteParamtypes } from '@nestjs/common/enums/route-paramtypes.enum';
import { getMetadataStorage } from 'class-validator';
import { from, Observable, switchMap } from 'rxjs';
import { AuthUser } from '../decorators';
import { HubsService } from '../../modules/hubs/hubs.service';

/** Requests where `hubId` means something else (the hub a staff member works for): never rewritten */
const NOT_A_SCOPE = /\/(staff|users|drivers|hubs|settings)(\/|$|\?)/i;

/**
 * False when the route validates its whole query with a DTO that has no `hubId` (catalog, coupons, inbox ...): those
 * lists are not per hub, and adding `hubId` there makes the validation pipe (forbidNonWhitelisted) reject the request
 * with 400 "property hubId should not exist".
 */
function queryTakesHubId(context: ExecutionContext): boolean {
  const cls: any = context.getClass?.();
  const method = context.getHandler?.()?.name;
  if (!cls || !method) return true;
  const args: Record<string, { index: number; data?: unknown }> = Reflect.getMetadata(ROUTE_ARGS_METADATA, cls, method) ?? {};
  const types: any[] = Reflect.getMetadata('design:paramtypes', cls.prototype, method) ?? [];
  return Object.entries(args)
    .filter(([key, a]) => key.startsWith(`${RouteParamtypes.QUERY}:`) && !a.data)
    .map(([, a]) => types[a.index])
    .filter((type) => typeof type === 'function' && type !== Object)
    .every((type) => getMetadataStorage().getTargetValidationMetadatas(type, '', false, false).some((m) => m.propertyName === 'hubId'));
}

/**
 * An Admin account that is tied to hubs sees those hubs only (a Super Admin looks after every hub and is never limited). Every admin request that takes a `hubId` - the
 * dashboard, orders and counts, customers, support tickets, messages, supplier bills, marketing, reports - is forced to
 * the admin's own hub here, on the server, whatever the app sends (an app can ask for another hub or for "all"). The hub's
 * customers are those inside its deliverable pincodes (see HubsService.customerScope). An account with no hub set
 * is not limited: it chooses a hub, or none.
 */
@Injectable()
export class AdminHubScopeInterceptor implements NestInterceptor {
  constructor(private readonly hubs: HubsService) {}

  intercept(context: ExecutionContext, next: CallHandler): Observable<unknown> {
    if (context.getType() !== 'http') return next.handle();
    const req = context.switchToHttp().getRequest();
    const user = req.user as AuthUser | undefined;
    if (!user || user.role !== 'ADMIN') return next.handle();
    const takesHubId = queryTakesHubId(context);
    const own = user.hubIds?.length ? user.hubIds : user.hubId != null ? [user.hubId] : [];
    if (own.length) return this.scope(req, own, next, takesHubId);
    // An Admin with no hub set: when the company has exactly one hub, that is their hub (they must never see "everything" by accident)
    return from(this.hubs.listActive().catch(() => [])).pipe(switchMap((active) => this.scope(req, active.length === 1 ? [active[0].id] : [], next, takesHubId)));
  }

  private scope(req: any, mine: number[], next: CallHandler, takesHubId: boolean): Observable<unknown> {
    if (!mine.length) return next.handle();
    const url = String(req.originalUrl ?? req.url ?? '');
    if (!/\/admin\//i.test(url) || NOT_A_SCOPE.test(url.split('?')[0])) return next.handle();

    // One hub: always that hub. Several hubs: the one the app asks for when it is one of the admin's own, else the first (an admin can
    // never read a hub that is not theirs, whatever the app sends).
    const asked = Number((req.query as any)?.hubId);
    const isRead = req.method === 'GET';
    // "All hubs" of a multi-hub admin (no hub asked for): a read covers all their hubs together (comma list); anything that
    // creates or changes something needs one hub, so it goes to the main one
    const single = String(mine.includes(asked) ? asked : mine[0]);
    const hubId = isRead && mine.length > 1 && !mine.includes(asked) ? mine.join(',') : single;
    // Express 5: `req.query` is a read-only getter, so it is replaced with an own property
    if (takesHubId) Object.defineProperty(req, 'query', { value: { ...req.query, hubId }, writable: true, configurable: true, enumerable: true });
    // a create / update for "this hub" (supplier bill, broadcast plan...) is for the admin's hub too
    if (req.body && typeof req.body === 'object' && !Array.isArray(req.body) && req.method !== 'GET' && 'hubId' in req.body) {
      req.body.hubId = Number(single);
    }
    return next.handle();
  }
}
