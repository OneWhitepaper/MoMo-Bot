import { closeSync, constants, fstatSync, openSync, readSync } from "node:fs";
import { isAbsolute } from "node:path";
import { z } from "zod";
import { slackTargetId } from "../../../packages/platform-contracts/src/workspace-portal.ts";

const fileLimit = 16_384;
const targetConfig = z.strictObject({ targets: z.array(z.strictObject({ id: z.string().regex(slackTargetId), url: z.string().max(1024) })).min(1).max(32) });
const invalidTargets = () => new Error("Invalid Slack management target configuration. Use a regular bounded target file and exact approved HTTPS origins.");

export function readSlackTargetsConfig(env: NodeJS.ProcessEnv): ReadonlyMap<string, string> | undefined {
  const file = env.MOMO_PLATFORM_SLACK_TARGETS_FILE;
  const origins = env.MOMO_PLATFORM_SLACK_TARGET_ORIGINS;
  if (!file && !origins) return;
  if (!file || !origins || !isAbsolute(file) || origins.length > fileLimit) throw invalidTargets();
  const approved = origins.split(",");
  if (approved.length > 32 || new Set(approved).size !== approved.length || approved.some(origin => {
    const url = URL.parse(origin);
    return !url || url.protocol !== "https:" || url.origin !== origin;
  })) throw invalidTargets();
  let fd: number | undefined;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    const info = fstatSync(fd);
    if (!info.isFile() || info.size > fileLimit) throw invalidTargets();
    const bytes = Buffer.alloc(fileLimit + 1);
    let size = 0;
    while (size < bytes.length) {
      const count = readSync(fd, bytes, size, bytes.length - size, null);
      if (!count) break;
      size += count;
    }
    if (size > fileLimit) throw invalidTargets();
    const { targets } = targetConfig.parse(JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(0, size))));
    const result = new Map<string, string>();
    for (const { id, url: text } of targets) {
      const url = URL.parse(text);
      if (!url || !approved.includes(url.origin) || url.href !== text || url.username || url.password || url.search || url.hash ||
          !/^\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*(?:\/[A-Za-z0-9_~-][A-Za-z0-9._~-]*)*\/?$/u.test(url.pathname) || result.has(id)) throw invalidTargets();
      result.set(id, text);
    }
    return result;
  } catch { throw invalidTargets(); }
  finally { if (fd !== undefined) closeSync(fd); }
}
