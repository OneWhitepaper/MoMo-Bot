import { z } from "zod";
import { PlatformError } from "./errors.ts";

export const operatorUuid = z.uuid().refine(value => value === value.toLowerCase());
export const operatorUserId = z.string().regex(/^[A-Za-z0-9_-]{1,256}$/u);
const cursorSchema = z.strictObject({
  v: z.literal(1), kind: z.string().min(1).max(80), filter: z.string().max(256),
  at: z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/u).refine(value => {
    const date = new Date(value);
    return !value.startsWith("0000-") && Number.isFinite(date.getTime()) && date.toISOString() === value.slice(0, 23) + "Z";
  }),
  id: operatorUserId,
});
export type OperatorCursor = z.infer<typeof cursorSchema>;
export const invalidOperatorQuery = () => new PlatformError(400, "invalid_request", "查询条件或分页位置无效。");
export const operatorMissing = () => new PlatformError(404, "not_found", "记录不存在或不可访问。");

export function operatorQuery(url: URL, allowed: readonly string[]): URLSearchParams {
  if (url.search.length > 4096 || [...url.searchParams].some(([key]) => !allowed.includes(key) || url.searchParams.getAll(key).length !== 1)) throw invalidOperatorQuery();
  return url.searchParams;
}

export function operatorPagination(search: URLSearchParams, kind: string, filter: string) {
  const rawLimit = search.get("limit");
  if (rawLimit !== null && !/^(?:[1-9]|[1-4][0-9]|50)$/u.test(rawLimit)) throw invalidOperatorQuery();
  const limit = rawLimit === null ? 25 : Number(rawLimit);
  const encoded = search.get("cursor");
  let cursor: OperatorCursor | null = null;
  if (encoded !== null) {
    if (!/^[A-Za-z0-9_-]{1,768}$/u.test(encoded)) throw invalidOperatorQuery();
    try {
      if (Buffer.from(encoded, "base64url").toString("base64url") !== encoded) throw invalidOperatorQuery();
      cursor = cursorSchema.parse(JSON.parse(Buffer.from(encoded, "base64url").toString("utf8")));
    } catch { throw invalidOperatorQuery(); }
    if (cursor.kind !== kind || cursor.filter !== filter) throw invalidOperatorQuery();
  }
  return { limit, cursor };
}

export function operatorPage<T extends { id: string; createdAt: string }>(rows: T[], limit: number, kind: string, filter: string) {
  const items = rows.slice(0, limit);
  const last = items.at(-1);
  const nextCursor = rows.length > limit && last ? Buffer.from(JSON.stringify({ v: 1, kind, filter, at: last.createdAt, id: last.id })).toString("base64url") : null;
  return { items, nextCursor };
}

export const literalPrefix = (value: string) => value.replace(/[\\%_]/gu, character => `\\${character}`) + "%";
