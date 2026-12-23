import type { CloudProviderId } from "@zli-v2/contracts";

import { Agent37Provider } from "./Agent37Provider.js";
import { BlaxelProvider } from "./BlaxelProvider.js";
import { BoatProvider } from "./BoatProvider.js";
import type { CloudProviderClient, FetchLike } from "./CloudProvider.js";
import { CreateosProvider } from "./CreateosProvider.js";
import { DaytonaProvider } from "./DaytonaProvider.js";
import { E2bProvider } from "./E2bProvider.js";
import { ExeProvider } from "./ExeProvider.js";
import { FreestyleProvider } from "./FreestyleProvider.js";
import { InstaboxProvider } from "./InstaboxProvider.js";
import { MorphProvider } from "./MorphProvider.js";
import { SpritesProvider } from "./SpritesProvider.js";
import { SuperserveProvider } from "./SuperserveProvider.js";
import { DigitalOceanProvider, HetznerProvider, LinodeProvider, VultrProvider } from "./serverProviders.js";
import { UpstashProvider } from "./UpstashProvider.js";

export type CloudProviders = Readonly<Record<CloudProviderId, CloudProviderClient>>;

/** A client for every service ZLI knows. `env` can point three of them at another address, for testing. */
export function cloudProviders(options: { env?: NodeJS.ProcessEnv; fetch?: FetchLike } = {}): CloudProviders {
  const { env = {}, fetch } = options;
  const shared = fetch ? { fetch } : {};
  const at = (apiUrl: string | undefined) => ({ ...shared, ...(apiUrl ? { apiUrl } : {}) });
  return {
    instabox: new InstaboxProvider(at(env.INSTABOX_API_URL)),
    e2b: new E2bProvider(shared),
    daytona: new DaytonaProvider(at(env.DAYTONA_API_URL)),
    sprites: new SpritesProvider(shared),
    upstash: new UpstashProvider(shared),
    blaxel: new BlaxelProvider(shared),
    freestyle: new FreestyleProvider(shared),
    morph: new MorphProvider(shared),
    boat: new BoatProvider(at(env.BOAT_API_BASE)),
    exe: new ExeProvider(shared),
    createos: new CreateosProvider(shared),
    superserve: new SuperserveProvider(shared),
    agent37: new Agent37Provider(shared),
    hetzner: new HetznerProvider(shared),
    digitalocean: new DigitalOceanProvider(shared),
    vultr: new VultrProvider(shared),
    linode: new LinodeProvider(shared),
  };
}
