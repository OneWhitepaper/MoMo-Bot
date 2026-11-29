import assert from "node:assert/strict";
import test from "node:test";
import { parseRuntimeSettings } from "../src/runtime-settings.ts";

test("defaults leave budgets and currency unset, while an explicit zero is preserved", () => {
  assert.deepEqual(parseRuntimeSettings({}), { brand: null, budgets: {}, billing: {} });
  assert.deepEqual(parseRuntimeSettings({ budgets: { monthlyUsd: 0, warnAtPercent: 100 } }), {
    brand: null, budgets: { monthlyUsd: 0, warnAtPercent: 100 }, billing: {},
  });
});

test("normalizes brand text and orders model keys without losing cache prices", () => {
  const brand = { name: " MoMo team ", tagline: " Welcome ", accent: "#4050aa", logo: "data:image/png;base64,AQID", favicon: "data:image/svg+xml;charset=utf-8,%3Csvg%2F%3E", supportUrl: "https://help.example.test/path?q=1" };
  const defaultPrice = { inputPerMillion: 4, outputPerMillion: 10 };
  const providerPrice = { inputPerMillion: 2, outputPerMillion: 7, cachedInputPerMillion: 0 };
  const parsed = parseRuntimeSettings({ brand, billing: { currency: "CNY", prices: { default: defaultPrice, " anthropic/model/revision ": providerPrice } } });
  assert.deepEqual(parsed.brand, { ...brand, name: "MoMo team", tagline: "Welcome" });
  assert.deepEqual(parsed.billing, { currency: "CNY", prices: { "anthropic/model/revision": providerPrice, default: defaultPrice } });
  assert.deepEqual(Object.keys(parsed.billing.prices!), ["anthropic/model/revision", "default"]);
});

test("rejects unsupported fields and out-of-range amounts without echoing input", () => {
  for (const value of [null, [], { token: "fixture-secret" }, { budgets: { monthlyUsd: -1 } }, { budgets: { monthlyUsd: Infinity } },
    { budgets: { warnAtPercent: 101 } }, { budgets: { warnAtPercent: 72.5 } }, { budgets: { dailyUsd: 1 } }, { billing: { currency: "cny" } },
    { billing: { prices: { default: { inputPerMillion: 1_000_001, outputPerMillion: 1 } } } },
    { billing: { prices: { default: { inputPerMillion: 1, outputPerMillion: 1, note: "fixture-secret" } } } },
    { brand: { name: "", accent: "#123" } }]) {
    assert.throws(() => parseRuntimeSettings(value), { message: "Invalid runtime settings" });
  }
});

test("requires bounded images and absolute HTTPS URLs without credentials", () => {
  const badUrls = ["https://user:password@help.example.test", "https://@help.example.test", "https:///help.example.test", "https://help.example.test\\redirect", "https://help.example.test/\t", "http://help.example.test"];
  for (const value of badUrls) {
    assert.throws(() => parseRuntimeSettings({ brand: { name: "Team", supportUrl: value } }));
    assert.throws(() => parseRuntimeSettings({ brand: { name: "Team", logo: value } }));
  }
  for (const logo of ["data:text/html,hello", "data:image/svg+xml,", "data:image/svg+xml,%0Z", "data:image/svg+xml,<svg/>", "data:image/png;base64,AR==", "data:image/png;base64,AQI", "data:image/png;base64,AQ\nD"]) {
    assert.throws(() => parseRuntimeSettings({ brand: { name: "Team", logo } }));
  }
  assert.throws(() => parseRuntimeSettings({ brand: { name: "Team", favicon: `data:image/png,${"a".repeat(120_000)}` } }));
  assert.deepEqual(parseRuntimeSettings({ brand: { name: "Team", logo: "data:image/png,%89PNG", favicon: "https://assets.example.test/icon.png" } }).brand,
    { name: "Team", logo: "data:image/png,%89PNG", favicon: "https://assets.example.test/icon.png" });
});

test("rejects duplicate normalized prices, prototype keys, wildcard rates and oversized tables", () => {
  const price = { inputPerMillion: 1, outputPerMillion: 2 };
  for (const prices of [
    { default: price, " default ": price },
    { "vendor/*": price },
    { constructor: price },
    JSON.parse('{"__proto__":{"inputPerMillion":1,"outputPerMillion":2}}'),
    Object.fromEntries(Array.from({ length: 201 }, (_, index) => [`model-${index}`, price])),
  ]) {
    assert.throws(() => parseRuntimeSettings({ billing: { prices } }));
  }
});
