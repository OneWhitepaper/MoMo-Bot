import { describe, expect, it } from "vitest";
import * as fleet from "./fleet-release.ts";
import type { FleetRegistryRelease } from "./fleet-registry.ts";

const artifact = Buffer.from("Synthetic MoMo fleet artifact\n");
const digest = "eb6a879276d6228282bf3b716656df2537c0291c87d85a6211c794be15de1185";
const release = (): FleetRegistryRelease => ({
  version: "1.2.3-rc.1",
  architecture: "arm64",
  sourceCommit: "a".repeat(40),
  buildId: "momo-1.2.3-rc.1-arm64",
  url: "https://github.com/OneWhitepaper/MoMo-Bot/releases/download/momo-v1.2.3-rc.1/momobot-1.2.3-rc.1-linux-arm64.tar.gz",
  sha256: digest,
  bytes: artifact.byteLength,
  dataSchema: 2,
  readableSchemas: [1, 2],
});

describe("MoMo fleet release preflight", () => {
  it("accepts the exact MoMo release and matches its declared bytes", () => {
    const manifest = release();
    const approved = fleet.pinFleetRelease(manifest, "arm64");
    expect(approved).toEqual(release());
    manifest.readableSchemas[0] = 3;
    expect(approved.readableSchemas).toEqual([1, 2]);
    expect(() => fleet.verifyFleetReleaseBytes(approved, artifact)).not.toThrow();
  });

  it("binds the release URL and manifest architecture to the intended Linux host", () => {
    const x64 = { ...release(), architecture: "x64" as const, url: release().url.replace("-linux-arm64", "-linux-x64") };
    expect(fleet.pinFleetRelease(x64, "x64")).toEqual(x64);
    expect(() => fleet.pinFleetRelease(x64, "arm64")).toThrow("Fleet release architecture does not match the host");
    expect(() => fleet.pinFleetRelease({ ...x64, url: release().url }, "x64")).toThrow("Fleet release URL is not the fixed MoMo release address");
  });

  it.each([
    ["the upstream publisher", release().url.replace("OneWhitepaper/MoMo-Bot", "milind-soni/OpenMausBot")],
    ["a redirect/lookalike host", release().url.replace("github.com", "github.com.example.test")],
    ["the mutable latest alias", release().url.replace("download/momo-v1.2.3-rc.1", "latest/download")],
    ["a mismatched release tag", release().url.replace("momo-v1.2.3-rc.1", "momo-v1.2.4")],
    ["a mismatched artifact version", release().url.replace("momobot-1.2.3-rc.1", "momobot-1.2.4")],
    ["a URL with credentials", release().url.replace("https://", "https://user@")],
    ["a URL with a query", `${release().url}?download=true`],
    ["a URL with a default-port alias", release().url.replace("github.com", "github.com:443")],
    ["a URL with path normalizations", release().url.replace("releases/download", "releases/../releases/download")],
    ["a URL with percent-encoded path bytes", release().url.replace("MoMo-Bot", "MoMo%2DBot")],
  ])("rejects %s before an artifact can be requested", (_name, url) => {
    expect(() => fleet.pinFleetRelease({ ...release(), url }, "arm64")).toThrow("Fleet release URL is not the fixed MoMo release address");
  });

  it.each([
    { version: "latest" }, { version: "1.02.3" }, { version: "1.2.3-01" }, { sourceCommit: "a".repeat(39) },
    { buildId: "a/b" }, { sha256: "f".repeat(63) }, { sha256: "F".repeat(64) },
    { bytes: 0 }, { bytes: 1.5 }, { bytes: Number.MAX_SAFE_INTEGER + 1 },
    { dataSchema: 0 }, { readableSchemas: [1] }, { readableSchemas: [1, 1, 2] }, { arbitrary: "unexpected" },
  ])("rejects malformed or ambiguous release metadata %#", (override) => {
    expect(() => fleet.pinFleetRelease({ ...release(), ...override }, "arm64")).toThrow("Invalid fleet release metadata");
  });

  it("rejects size and hash mismatches even when the URL and manifest are valid", () => {
    const approved = fleet.pinFleetRelease(release(), "arm64");
    expect(() => fleet.verifyFleetReleaseBytes(approved, artifact.subarray(1))).toThrow("Fleet release artifact does not match its manifest");
    const changed = Buffer.from(artifact);
    changed[0] = 0;
    expect(() => fleet.verifyFleetReleaseBytes(approved, changed)).toThrow("Fleet release artifact does not match its manifest");
  });

  it("uses the actual typed-array byte count when matching the size commitment", () => {
    const approved = fleet.pinFleetRelease({ ...release(), bytes: artifact.byteLength + 1 }, "arm64");
    const bytes = Buffer.from(artifact);
    Object.defineProperty(bytes, "byteLength", { value: artifact.byteLength + 1 });
    expect(() => fleet.verifyFleetReleaseBytes(approved, bytes)).toThrow("Fleet release artifact does not match its manifest");
  });

  it("accepts a regular buffer slice without consulting caller-owned properties", () => {
    const approved = fleet.pinFleetRelease(release(), "arm64");
    const slice = Buffer.concat([Buffer.from("ignored"), artifact, Buffer.from("ignored")]).subarray(7, 7 + artifact.byteLength);
    for (const key of ["buffer", "byteLength", "byteOffset"]) Object.defineProperty(slice, key, { get() { throw new Error(key); } });
    expect(() => fleet.verifyFleetReleaseBytes(approved, slice)).not.toThrow();
  });

  it.each([
    ["shared backing storage", () => new SharedArrayBuffer(artifact.byteLength)],
    ["resizable backing storage", () => Reflect.construct(ArrayBuffer, [artifact.byteLength, { maxByteLength: artifact.byteLength + 1 }]) as ArrayBuffer],
  ] as const)("rejects %s even if the bytes match", (_name, buffer) => {
    const bytes = new Uint8Array(buffer());
    bytes.set(artifact);
    Object.defineProperty(bytes, "buffer", { value: artifact.buffer });
    expect(() => fleet.verifyFleetReleaseBytes(fleet.pinFleetRelease(release(), "arm64"), bytes)).toThrow("Fleet release artifact does not match its manifest");
  });
});
