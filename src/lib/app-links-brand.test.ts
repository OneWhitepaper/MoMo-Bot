import { afterEach, expect, it } from "vitest";
import { HELP_CENTER_URL, helpCenterUrl } from "./app-links";
import { applyBrand, DEFAULT_BRAND } from "./brand";

afterEach(() => applyBrand({ brand: DEFAULT_BRAND, source: "default", file: "" }));

it("uses the default help destination before a workspace brand is applied", () => {
  expect(helpCenterUrl()).toBe(HELP_CENTER_URL);
});

it("resolves help from the currently applied workspace without retaining another workspace's address", () => {
  for (const workspace of ["alpha", "beta"]) {
    const supportUrl = `https://${workspace}.example.test/help`;
    applyBrand({ brand: { name: workspace, supportUrl }, source: "file", file: "fixture" });
    expect(helpCenterUrl()).toBe(supportUrl);
  }
  applyBrand({ brand: { name: "No support override" }, source: "file", file: "fixture" });
  expect(helpCenterUrl()).toBe(HELP_CENTER_URL);
});

it.each(["javascript:alert(1)", "http://support.example.test", "https://user:pass@example.test", "not a URL"])("does not open an unsafe brand help destination: %s", supportUrl => {
  applyBrand({ brand: { name: "Invalid support", supportUrl }, source: "file", file: "fixture" });
  expect(helpCenterUrl()).toBe(HELP_CENTER_URL);
});
