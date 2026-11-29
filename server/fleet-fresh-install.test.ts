import { describe, expect, it } from "vitest";
import { installFleetFreshHost } from "./fleet-fresh-install.ts";

describe("fresh Fleet installation", () => {
  it("refuses caller authority arguments before touching installation namespaces", () => {
    expect(() => installFleetFreshHost({ domain: "fleet.example.test", nextPort: 9120, nextUid: 50000,
      retired: true, pid: process.pid, root: "/tmp" })).toThrow("arguments_not_supported");
  });
  it("refuses a development process as the fixed installed root parent", () => {
    expect(() => installFleetFreshHost({ domain: "fleet.example.test", nextPort: 9120, nextUid: 50000 }))
      .toThrow("installation_unavailable");
  });
});
