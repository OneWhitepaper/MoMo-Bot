import { describe, expect, it } from "vitest";

import { frameForMember, VisibleSet, type FrameContext } from "../bot-visibility.ts";
import { ReplayBuffer, type ReplayFrame } from "./sse-replay.ts";

const frame = (seq: number, chars = 10, kind = "message"): ReplayFrame => {
  const text = `${seq}:`.padEnd(chars, "x");
  return { seq, kind, frame: text, clientFrame: text, payload: { kind } };
};
const seqs = (buffer: ReplayBuffer) => [...buffer].map((entry) => entry.seq);
/** What a stream resuming after `since` is sent: a slot with no frame is skipped. */
const replayed = (buffer: ReplayBuffer, since: number) =>
  [...buffer].filter((entry) => entry.seq > since && (entry.frame !== null || entry.clientFrame !== null || entry.payload !== null)).map((entry) => entry.seq);

describe("ReplayBuffer", () => {
  it("keeps the newest frames up to its count", () => {
    const buffer = new ReplayBuffer(3, 1_000_000);
    for (let seq = 1; seq <= 5; seq++) buffer.push(frame(seq));
    expect(seqs(buffer)).toEqual([3, 4, 5]);
  });

  it("drops the oldest frames once they hold more than its size, payloads counted", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    for (let seq = 1; seq <= 10; seq++) buffer.push(frame(seq, 200));
    expect(seqs(buffer)).toEqual([9, 10]);
  });

  it("counts a member frame that differs from the admin frame", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    for (let seq = 1; seq <= 4; seq++) buffer.push({ ...frame(seq, 200), clientFrame: "y".repeat(200) });
    expect(seqs(buffer)).toEqual([4]);
  });

  it("keeps the newest frame even when it alone is over the size", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    buffer.push(frame(1));
    buffer.push(frame(2, 5_000));
    expect(seqs(buffer)).toEqual([2]);
    expect(buffer.covers(1, 2)).toBe(true);
    expect(buffer.covers(0, 2)).toBe(false);
  });

  it("covers a cursor only when no frame after it was dropped", () => {
    const empty = new ReplayBuffer();
    expect(empty.covers(4, 4)).toBe(true);
    expect(empty.covers(3, 4)).toBe(false);
    const buffer = new ReplayBuffer(2, 1_000_000);
    for (let seq = 1; seq <= 4; seq++) buffer.push(frame(seq));
    expect(buffer.covers(2, 4)).toBe(true);
    expect(buffer.covers(4, 4)).toBe(true);
    expect(buffer.covers(1, 4)).toBe(false);
  });

  it("keeps a screen frame's slot, never its picture", () => {
    const buffer = new ReplayBuffer(500, 1_000);
    buffer.push(frame(1, 400));
    for (let seq = 2; seq <= 50; seq++) buffer.push(frame(seq, 100, "screen"));
    expect(seqs(buffer)[0]).toBe(1);
    expect(replayed(buffer, 0)).toEqual([1]);
  });

  it("keeps a power frame's slot, never the frame: a stream resuming from before it gets the rest, with no gap", () => {
    const buffer = new ReplayBuffer();
    buffer.push(frame(1));
    buffer.push(frame(2, 10, "power"));
    buffer.push(frame(3));
    expect(replayed(buffer, 1)).toEqual([3]);
    expect(buffer.covers(1, 3)).toBe(true);
    expect(seqs(buffer)).toEqual([1, 2, 3]);
  });
});


it("retains an admin workspace notice for replay without a private thread or a member frame", () => {
  const payload = { kind: "notify", notification: { kind: "spend", scope: "workspace", title: "Monthly spend warning", body: "$0.06 of $0.10", id: "cost", at: 1, read: false } };
  const buffer = new ReplayBuffer();
  buffer.push({ seq: 9, kind: "notify", payload, frame: JSON.stringify(payload), clientFrame: null });
  expect(buffer.covers(8, 9)).toBe(true);
  const [entry] = [...buffer];
  expect(entry!.clientFrame).toBeNull();
  expect(JSON.parse(entry!.frame!)).toEqual(payload);
  for (const admin of [true, false]) {
    const visible = new VisibleSet([], [], { kind: admin ? "all" : "member" }, undefined, { of: () => "member:private-author", person: "viewer" });
    const ctx: FrameContext = { visible, webhook: () => undefined, freshBot: () => undefined, freshGroup: () => undefined };
    expect(frameForMember(entry!.payload!, ctx, { bots: new Set(), groups: new Set() })).toEqual(admin ? payload : undefined);
  }
});
