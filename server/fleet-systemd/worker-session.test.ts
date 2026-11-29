import { expect, it } from "vitest";
import { openFleetSystemdWorkerSession } from "./worker-session.ts";

it("refuses a development importer before touching the native store", () => {
  expect(() => openFleetSystemdWorkerSession()).toThrow("retirement_required");
});
it("rejects caller supplied manager or parent authority", () => {
  expect(() => (openFleetSystemdWorkerSession as (...args: unknown[]) => unknown)({ parentPid: process.ppid, invocation: "owned" }))
    .toThrow("arguments_not_supported");
});
