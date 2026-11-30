import type { TeamCatalog } from "./team-library.ts";
import { TEAM_LIBRARY_REPOSITORY_ENV, teamLibrarySource } from "./team-library-source.ts";

type Fetcher = typeof fetch;

const PICTURE_MAX_BYTES = 64 * 1024;
const MAX_PICTURES = 120;
const MAX_CACHED = 500;
const TYPES = { webp: "image/webp", png: "image/png", jpg: "image/jpeg" } as const;

const looksLike = (kind: keyof typeof TYPES, bytes: Uint8Array) => {
  const ascii = (from: number, to: number) => String.fromCharCode(...bytes.subarray(from, to));
  if (kind === "webp") return bytes.length > 12 && ascii(0, 4) === "RIFF" && ascii(8, 12) === "WEBP";
  if (kind === "png") return bytes.length > 8 && bytes[0] === 0x89 && ascii(1, 4) === "PNG";
  return bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
};

const cache = new Map<string, string>();

async function readPicture(url: string, path: string, fetcher: Fetcher): Promise<string | null> {
  const kind = path.slice(path.lastIndexOf(".") + 1) as keyof typeof TYPES;
  if (!(kind in TYPES)) return null;
  try {
    const response = await fetcher(url, {
      headers: { accept: "image/*" }, redirect: "error", signal: AbortSignal.timeout(10_000),
    });
    if (!response.ok || Number(response.headers.get("content-length") ?? 0) > PICTURE_MAX_BYTES) return null;
    const bytes = new Uint8Array(await response.arrayBuffer());
    if (bytes.byteLength > PICTURE_MAX_BYTES || !looksLike(kind, bytes)) return null;
    return `data:${TYPES[kind]};base64,${Buffer.from(bytes).toString("base64")}`;
  } catch {
    return null;
  }
}

/** The catalog with each named picture read into a data: URL, or left out. */
export async function withCatalogPictures(catalog: TeamCatalog, fetcher: Fetcher = fetch): Promise<TeamCatalog> {
  const paths = [...new Set(catalog.teams.flatMap((team) => (team.avatars ?? []).flatMap((face) => (face.picture ? [face.picture] : []))))]
    .slice(0, MAX_PICTURES);
  const source = teamLibrarySource({ [TEAM_LIBRARY_REPOSITORY_ENV]: catalog.repositoryUrl ?? undefined });
  const urlFor = (path: string) => source ? `${source.rawRoot}/${path.split("/").map(encodeURIComponent).join("/")}` : null;
  await Promise.all(paths.map(async (path) => {
    const url = urlFor(path);
    if (!url || cache.has(url)) return;
    const picture = await readPicture(url, path, fetcher);
    if (!picture) return;
    if (cache.size >= MAX_CACHED) cache.delete(cache.keys().next().value!);
    cache.set(url, picture);
  }));
  return {
    ...catalog,
    teams: catalog.teams.map((team) => team.avatars ? {
      ...team,
      avatars: team.avatars.map(({ picture, ...face }) => {
        const url = picture ? urlFor(picture) : null;
        const read = url ? cache.get(url) : undefined;
        return read ? { ...face, picture: read } : face;
      }),
    } : team),
  };
}
