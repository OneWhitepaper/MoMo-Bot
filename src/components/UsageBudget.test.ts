import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { ConfigStatus } from "@/state/store";
import { budgetTone, spendingFeatureAvailable, UsageBudgetCards, type BudgetState } from "./UsageBudget";

const fixture = vi.hoisted(() => ({ config: null as ConfigStatus | null }));
vi.mock("@/state/store", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/state/store")>(),
  useStore: () => ({ state: { config: fixture.config }, dispatch: () => {} }),
}));
afterEach(() => vi.unstubAllGlobals());

function config(features: Array<"budgets" | "pricing">, extra: Partial<ConfigStatus> = {}): ConfigStatus {
  const unavailable = { available: false, active: false, reason: "unavailable" } as const;
  const available = { available: true, active: false, reason: "unconfigured" } as const;
  return {
    composio: { configured: false }, box: { configured: false }, vps: { configured: false, sshAlias: "" },
    rooms: { turnTimeoutMinutes: 30 }, localVm: { mode: "shared", maxInstances: 1 }, edition: { edition: "oss", features: [] },
    runtimeCapabilities: { mode: "local", source: "local", revision: 0, features: {
      branding: unavailable, hostedAccess: unavailable, managedModels: unavailable, fleet: unavailable,
      budgets: features.includes("budgets") ? available : unavailable, pricing: features.includes("pricing") ? available : unavailable,
    } },
    ...extra,
  } as ConfigStatus;
}

const budget: BudgetState = { month: "2026-09", monthlyUsd: 50, spentUsd: 42.5, percent: 85, warnAtPercent: 80, warn: true, exceeded: false };

describe("usage budget and prices cards", () => {
  it("ignore edition metadata when the runtime does not support budgets or pricing", () => {
    fixture.config = config([], { edition: { edition: "enterprise", features: ["budgets", "billing"] } });
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget }))).toBe("");
    expect(spendingFeatureAvailable(fixture.config, "budgets")).toBe(false);
  });

  it("show the cap, its warning state, and the price list according to runtime support", () => {
    fixture.config = config(["budgets"], { budgets: { monthlyUsd: 50, warnAtPercent: 80 } });
    const budgetsOnly = renderToStaticMarkup(createElement(UsageBudgetCards, { budget }));
    expect(budgetsOnly).toContain("Monthly spend limit");
    expect(budgetsOnly).toContain("Nearing the limit");
    expect(budgetsOnly).toContain("$42.50 of $50.00 (85%)");
    expect(budgetsOnly).toContain('aria-valuenow="85"');
    expect(budgetsOnly).not.toContain("Sell prices");

    fixture.config = config(["budgets", "pricing"], { billing: { currency: "EUR", prices: { "claude-sonnet-5": { inputPerMillion: 4, outputPerMillion: 20 } } } });
    const both = renderToStaticMarkup(createElement(UsageBudgetCards, { budget: { ...budget, spentUsd: 50, percent: 100, exceeded: true } }));
    expect(both).toContain("Limit reached");
    expect(both).toContain("Sell price estimates");
    expect(both).toContain('value="claude-sonnet-5"');
    expect(both).toContain('value="EUR"');
  });

  it("says when no cap is set and tones the bar by state", () => {
    fixture.config = config(["budgets"]);
    expect(renderToStaticMarkup(createElement(UsageBudgetCards, { budget: null }))).toContain("No limit is set");
    expect(budgetTone(null)).toBe("quiet");
    expect(budgetTone(budget)).toBe("warning");
    expect(budgetTone({ ...budget, exceeded: true })).toBe("danger");
    expect(budgetTone({ ...budget, warn: false })).toBe("quiet");
  });
});
