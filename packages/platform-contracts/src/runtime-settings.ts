import { z } from "zod";

const imageLogoLimit = 300_000;
const imageFaviconLimit = 120_000;
const rate = z.number().min(0).max(1_000_000);
const printable = (value: string) => !/[\p{Cc}]/u.test(value);

export const runtimeBudgetFields = {
  monthlyUsd: rate.optional(),
  warnAtPercent: z.number().int().min(1).max(100).optional(),
};
export const runtimePriceFields = {
  inputPerMillion: rate,
  outputPerMillion: rate,
  cachedInputPerMillion: rate.optional(),
};
export const runtimeCurrency = z.string().regex(/^[A-Z]{3}$/);
export const runtimeModelKey = z.string().min(1).max(160);
export const runtimeBrandFields = {
  name: z.string().trim().min(1, "name must not be empty").max(40, "name must be 40 characters or fewer"),
  tagline: z.string().trim().max(120, "tagline must be 120 characters or fewer").optional(),
  accent: z.string().regex(/^#[0-9a-fA-F]{6}$/, "accent must be a 6-digit hex colour such as #C2510A").optional(),
};

function httpsUrl(value: string): boolean {
  if (!/^https:\/\/[^/?#\\@\s]+(?:[/?#]|$)/.test(value) || !printable(value) || /[\\\s]/u.test(value)) return false;
  const url = URL.parse(value);
  return url?.protocol === "https:" && url.hostname !== "" && !url.username && !url.password;
}

function inlineImage(value: string): boolean {
  const header = /^data:image\/(?:png|jpeg|webp|gif|avif|svg\+xml)(?:;charset=utf-8)?(;base64)?,/i.exec(value);
  if (!header) return false;
  const payload = value.slice(header[0].length);
  if (!payload) return false;
  if (!header[1]) return /^(?:[a-z0-9_.!~*'()-]|%[a-f0-9]{2})+$/i.test(payload);
  if (payload.length % 4 || !/^[A-Za-z0-9+/]+={0,2}$/.test(payload) || !printable(payload)) return false;
  return btoa(atob(payload)) === payload;
}

const imageUrl = (max: number) => z.string().max(max).refine(value => httpsUrl(value) || inlineImage(value));
const runtimeBrand = z.strictObject({
  ...runtimeBrandFields,
  name: z.string().refine(printable).pipe(runtimeBrandFields.name),
  tagline: z.string().refine(printable).pipe(runtimeBrandFields.tagline.unwrap()).optional(),
  logo: imageUrl(imageLogoLimit).optional(),
  favicon: imageUrl(imageFaviconLimit).optional(),
  supportUrl: z.string().max(2048).refine(httpsUrl).optional(),
});
const modelPrice = z.strictObject(runtimePriceFields);

function normalizedPrices(value: unknown): Record<string, z.output<typeof modelPrice>> {
  if (value === null || typeof value !== "object" || Array.isArray(value)) throw new Error("Invalid runtime settings");
  const entries = Object.entries(value);
  if (entries.length > 200) throw new Error("Invalid runtime settings");
  const prices = new Map<string, z.output<typeof modelPrice>>();
  for (const [key, input] of entries) {
    const name = key.trim();
    const price = modelPrice.safeParse(input);
    if (!runtimeModelKey.safeParse(name).success || !printable(key) || name.includes("*") || Object.hasOwn(Object.prototype, name) || name === "prototype" || prices.has(name) || !price.success) {
      throw new Error("Invalid runtime settings");
    }
    prices.set(name, price.data);
  }
  return Object.fromEntries([...prices].sort(([left], [right]) => left < right ? -1 : left > right ? 1 : 0));
}

const settingsSchema = z.strictObject({
  brand: runtimeBrand.nullable().default(null),
  budgets: z.strictObject(runtimeBudgetFields).default({}),
  billing: z.strictObject({ currency: runtimeCurrency.optional(), prices: z.unknown().optional() }).default({}),
});

export type RuntimeSettings = {
  brand: z.output<typeof runtimeBrand> | null;
  budgets: z.output<typeof settingsSchema>["budgets"];
  billing: { currency?: string; prices?: Record<string, z.output<typeof modelPrice>> };
};

/** Parses desired runtime settings without returning field values in errors. */
export function parseRuntimeSettings(input: unknown): RuntimeSettings {
  const result = settingsSchema.safeParse(input);
  if (!result.success) throw new Error("Invalid runtime settings");
  const { brand, budgets, billing } = result.data;
  return { brand, budgets, billing: {
    ...(billing.currency === undefined ? {} : { currency: billing.currency }),
    ...(billing.prices === undefined ? {} : { prices: normalizedPrices(billing.prices) }),
  } };
}
