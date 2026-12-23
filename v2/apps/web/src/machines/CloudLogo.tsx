import { CLOUD_PROVIDER_PLANS, type CloudProviderId } from "@zli-v2/contracts";

/** Each service's own mark, taken from its website. The marks belong to their owners. */
const FILES = import.meta.glob<string>("./logos/*", { eager: true, query: "?url", import: "default" });
const LOGOS = new Map(Object.entries(FILES).map(([path, url]) => [path.replace(/^.*\/|\.\w+$/gu, ""), url]));

/** Marks that come with a background of their own, which fills the tile. */
const FILLED = new Set<CloudProviderId>([
  "instabox",
  "e2b",
  "sprites",
  "upstash",
  "blaxel",
  "morph",
  "exe",
  "createos",
  "superserve",
  "hetzner",
]);

/** The logo on a light tile, since most of these marks are drawn for one. The name always stands beside it. */
export function CloudLogo({ provider, size = 28 }: { provider: CloudProviderId; size?: number }) {
  return (
    <span
      className={`cloud-logo${size < 24 ? " is-small" : ""}${FILLED.has(provider) ? " is-filled" : ""}`}
      style={{ width: size, height: size }}
      title={CLOUD_PROVIDER_PLANS[provider].displayName}
    >
      <img src={LOGOS.get(provider)} alt="" draggable={false} />
    </span>
  );
}
