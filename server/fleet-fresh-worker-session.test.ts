import { expect, it } from "vitest";
import { openFleetFreshWorkerSession } from "./fleet-fresh-worker-session.ts";

it("refuses a noninstalled importer without opening any store", () => {
  expect(() => openFleetFreshWorkerSession()).toThrow("retirement_required");
});
it("refuses supplied worker authority before opening any store", () => {
  expect(() => (openFleetFreshWorkerSession as (...input: unknown[]) => unknown)({ parentPid: process.ppid, admitted: true }))
    .toThrow("arguments_not_supported");
});
