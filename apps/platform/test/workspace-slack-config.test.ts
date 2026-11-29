import assert from "node:assert/strict";
import { mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { readSlackTargetsConfig } from "../src/workspace-slack-config.ts";

test("Slack management targets are optional and restrict landing URLs to approved exact HTTPS origins", t => {
  const dir = mkdtempSync(join(tmpdir(), "momo-slack-targets-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const origin = "https://slack-target.example.test";
  const file = join(dir, "targets.json");
  const env = { MOMO_PLATFORM_SLACK_TARGETS_FILE: file, MOMO_PLATFORM_SLACK_TARGET_ORIGINS: origin };
  const write = (url: string) => writeFileSync(file, JSON.stringify({ targets: [{ id: "setup-main", url }] }), { mode: 0o600 });
  assert.equal(readSlackTargetsConfig({}), undefined);
  write(`${origin}/manage/start`);
  assert.deepEqual(readSlackTargetsConfig(env), new Map([["setup-main", `${origin}/manage/start`]]));
  assert.throws(() => readSlackTargetsConfig({ MOMO_PLATFORM_SLACK_TARGETS_FILE: file }));
  assert.throws(() => readSlackTargetsConfig({ MOMO_PLATFORM_SLACK_TARGET_ORIGINS: origin }));
  assert.throws(() => readSlackTargetsConfig({ ...env, MOMO_PLATFORM_SLACK_TARGET_ORIGINS: `${origin}/` }));
  for (const url of [origin, `${origin}/`, `${origin}/manage?team=a`, `${origin}/manage#x`, `${origin}/manage%2Fx`, `${origin}/x/../manage`,
    `${origin}/manage%252fx`, `//slack-target.example.test/manage`, `http://slack-target.example.test/manage`,
    "https://fixture@slack-target.example.test/manage", `${origin}.another.test/manage`, `${origin}:444/manage`]) {
    write(url);
    assert.throws(() => readSlackTargetsConfig(env), Error, url);
  }
  write(`${origin}/manage`);
  const link = join(dir, "link.json"); symlinkSync(file, link);
  assert.throws(() => readSlackTargetsConfig({ ...env, MOMO_PLATFORM_SLACK_TARGETS_FILE: link }));
  writeFileSync(file, " ".repeat(16_385));
  assert.throws(() => readSlackTargetsConfig(env));
});
