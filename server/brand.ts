import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";

import { runtimeBrandFields } from "../packages/platform-contracts/src/runtime-settings.ts";
import { PRODUCT_NAME } from "../shared/product-brand.ts";
import { DATA_DIR } from "./config.ts";

const MAX_LOGO_CHARS = 300_000;
const MAX_FAVICON_CHARS = 120_000;

export const brandSchema = z
  .object({
    ...runtimeBrandFields,
    /** Welcome-screen mark: an inline data:image/... URI or an https:// URL. */
    logo: z
      .string()
      .max(MAX_LOGO_CHARS, `logo must be under ${MAX_LOGO_CHARS} characters (inline a small SVG or link an https:// image)`)
      .refine((v) => v.startsWith("data:image/") || v.startsWith("https://"), "logo must be a data:image/... URI or an https:// URL")
      .optional(),
    /** Where "get help" points for this deployment. */
    supportUrl: z.string().url().startsWith("https://", "supportUrl must be an https:// URL").optional(),
    /** Tab and home-screen icon: an inline data:image/... URI (PNG or SVG, small) or an https:// URL. */
    favicon: z
      .string()
      .max(MAX_FAVICON_CHARS, `favicon must be under ${MAX_FAVICON_CHARS} characters (a 64px PNG or a small SVG)`)
      .refine((v) => v.startsWith("data:image/") || v.startsWith("https://"), "favicon must be a data:image/... URI or an https:// URL")
      .optional(),
  })
  .strict();

export type Brand = z.infer<typeof brandSchema>;

export { PRODUCT_NAME };
export const DEFAULT_BRAND: Brand = { name: PRODUCT_NAME };

export interface BrandStatus {
  brand: Brand;
  /** "file" when brand.json is applied; "default" otherwise (see notice for why). */
  source: "default" | "file";
  /** The path consulted, so an operator knows where to put the file. */
  file: string;
  /** Why the file was not applied, in terms of what to change. */
  notice?: string;
}

type AppliedBrand = Omit<BrandStatus, "notice">;

export function brandFile(): string {
  return process.env.OMB_BRAND_FILE || join(DATA_DIR, "brand.json");
}

/** Never throws. */
export function readBrand(file = brandFile()): BrandStatus {
  const fallback = (notice?: string): BrandStatus =>
    notice ? { brand: DEFAULT_BRAND, source: "default", file, notice } : { brand: DEFAULT_BRAND, source: "default", file };
  if (!existsSync(file)) return fallback();
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(file, "utf8"));
  } catch (error) {
    return fallback(`${file} is not valid JSON (${error instanceof Error ? error.message : String(error)}); using the default brand`);
  }
  const parsed = brandSchema.safeParse(raw);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where = issue?.path.length ? `${issue.path.join(".")}: ` : "";
    return fallback(`${file}: ${where}${issue?.message ?? "invalid"}; using the default brand`);
  }
  return { brand: parsed.data, source: "file", file };
}

let brandingAllowed = () => false;
let appliedBrand = (): AppliedBrand | null => null;

export function initializeBrandSource(allowed: () => boolean, applied: () => AppliedBrand | null = () => null): void {
  brandingAllowed = allowed;
  appliedBrand = applied;
}

/** Resolves the displayed brand from the current file and the runtime's branding capability. */
export function loadBrand(options: { file?: string; allowed?: boolean } = {}): BrandStatus {
  const retained = options.file === undefined && options.allowed === undefined ? appliedBrand() : null;
  if (retained) return retained;
  const status = readBrand(options.file);
  if (status.source !== "file" || (options.allowed ?? brandingAllowed())) return status;
  return { ...status, brand: DEFAULT_BRAND, source: "default", notice: `${status.file}: branding is unavailable on this runtime` };
}

export function describeBrand(status: BrandStatus): string {
  if (status.source === "file") return `brand: ${status.brand.name} (from ${status.file})`;
  return `brand: default${status.notice ? ` (${status.notice})` : ""}`;
}

export function productName(status: BrandStatus = loadBrand()): string {
  return status.brand.name;
}
