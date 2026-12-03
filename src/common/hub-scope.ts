import { applyDecorators } from '@nestjs/common';
import { ApiPropertyOptional } from '@nestjs/swagger';
import { Transform } from 'class-transformer';
import { IsOptional, ValidateBy } from 'class-validator';

/**
 * Which hub(s) a hub-aware read is about: one hub id, or - for an Admin who manages several hubs and looks at "All hubs" -
 * the list of their hubs. Undefined = no hub filter (every hub).
 */
export type HubIds = number | number[];

/** Prisma filter for an Int hub column: `hubId: hubIs(scope)` */
export const hubIs = (h: HubIds): number | { in: number[] } => (Array.isArray(h) ? { in: h } : h);

/** The ids as a list (a single hub is a list of one) */
export const hubList = (h: HubIds | null | undefined): number[] | undefined => (h == null ? undefined : Array.isArray(h) ? h : [h]);

const parse = (value: unknown): HubIds | undefined => {
  if (value === undefined || value === null || value === '') return undefined;
  const parts = Array.isArray(value) ? value : String(value).split(',');
  const nums = parts.map((p) => Number(String(p).trim()));
  if (nums.some((n) => !Number.isInteger(n))) return NaN as unknown as number; // fails the check below
  return nums.length === 1 ? nums[0] : nums;
};

/** `hubId` of a hub-aware list: "3" or "3,5" (the second only comes from the server's own scope for a multi-hub Admin) */
export function HubScopeParam(description = 'Only this hub (omit for all hubs)') {
  return applyDecorators(
    ApiPropertyOptional({ description, type: String }),
    IsOptional(),
    Transform(({ value }) => parse(value)),
    ValidateBy({ name: 'isHubScope', validator: { validate: (v) => (Array.isArray(v) ? v.length > 0 && v.every(Number.isInteger) : Number.isInteger(v)), defaultMessage: () => 'hubId must be a hub id or a comma-separated list of hub ids' } }),
  );
}
