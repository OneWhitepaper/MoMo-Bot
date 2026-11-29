import { FLEET_SLUG } from "./fleet.ts";
import { pinFleetRelease, type PinnedFleetRelease } from "./fleet-release.ts";
import type { FleetRegistryRelease } from "./fleet-registry.ts";

export interface FleetReleaseSelection {
  readonly path: string;
  readonly previousContent: string;
  readonly selectedContent: string;
  observe(raw: Uint8Array | null): "previous" | "selected" | "unchanged" | "conflict";
}

function dropIn(release: PinnedFleetRelease, slug: string): string {
  const root = `/opt/momo/releases/${release.version}-${release.sha256}`;
  const launch = `${root}/runtime/node ${root}/payload/node_modules/momobot/cli.js`;
  return "[Service]\nExecStart=\n" + `ExecStart=${launch} serve --port \${OMB_PORT} --data-dir \${OMB_DATA_DIR} --public-url \${OMB_PUBLIC_URL} --label ${slug} --no-pair\n`;
}

/** Describes the exact drop-in transition; matching bytes alone do not establish installed release or runtime identity. */
export function planFleetReleaseSelection(input: {
  slug: string;
  architecture: FleetRegistryRelease["architecture"];
  previousRelease: unknown;
  selectedRelease: unknown;
}): FleetReleaseSelection {
  const { slug, architecture, previousRelease, selectedRelease } = input;
  if (typeof slug !== "string" || !FLEET_SLUG.test(slug)) throw new Error("Invalid Fleet workspace slug");
  const previous = pinFleetRelease(previousRelease, architecture), selected = pinFleetRelease(selectedRelease, architecture);
  const before = dropIn(previous, slug), after = dropIn(selected, slug);
  if (before === after && JSON.stringify(previous) !== JSON.stringify(selected)) throw new Error("Fleet release slot has conflicting metadata");
  const beforeBytes = Buffer.from(before), afterBytes = Buffer.from(after);
  return Object.freeze({
    path: `/etc/systemd/system/openmausbot@${slug}.service.d/90-momo-release.conf`, previousContent: before, selectedContent: after,
    observe(raw: Uint8Array | null) {
      if (raw && afterBytes.equals(raw)) return before === after ? "unchanged" : "selected";
      if (raw && beforeBytes.equals(raw)) return "previous";
      return "conflict";
    },
  });
}
