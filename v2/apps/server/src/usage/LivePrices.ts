import { promises as fs } from "node:fs";

import { writeFileAtomic } from "../browser-tool/browserTool.js";
import { type ModelPrice, type PriceTable, parseLiteLlmPrices } from "./pricing.js";

/** LiteLLM's public price list, the source T3 Code and most usage tools price from. */
export const LITELLM_PRICES_URL =
  "https://raw.githubusercontent.com/BerriAI/litellm/main/model_prices_and_context_window.json";
const LITELLM_PRICES_API_URL =
  "https://api.github.com/repos/BerriAI/litellm/contents/model_prices_and_context_window.json?ref=main";

const DAY_MS = 24 * 60 * 60 * 1000;
const FETCH_TIMEOUT_MS = 15_000;
/** A failed fetch is tried again after this long, not on every report. */
const RETRY_AFTER_MS = 30 * 60 * 1000;

type Saved = { version: 1; fetchedAt: string; prices: Record<string, ModelPrice> };

export type LivePriceState = { table?: PriceTable; source: "live" | "saved" | "builtin"; fetchedAt?: string };

type Fetch = (url: string, init: { headers: Record<string, string>; signal: AbortSignal }) => Promise<Response>;

/**
 * Model prices fetched from LiteLLM's list and saved beside ZLI's data, refreshed once a day. Only the public list is
 * requested; nothing about the person or their use is sent. Until a list has been fetched, ZLI's own prices apply.
 */
export class LivePrices {
  private loaded = false;
  private table: PriceTable | undefined;
  private fetchedAt: number | undefined;
  private refreshing: Promise<void> | undefined;
  private lastFailure = 0;

  constructor(private readonly options: { path: string; fetch?: Fetch; now?: () => number; enabled?: boolean }) {}

  /** The list to price with now. The first read with nothing saved waits for one fetch; later ones refresh behind. */
  async read(): Promise<LivePriceState> {
    if (this.options.enabled === false) return { source: "builtin" };
    if (!this.loaded) await this.load();
    const now = this.now();
    const stale = this.fetchedAt === undefined || now - this.fetchedAt > DAY_MS;
    if (stale && now - this.lastFailure > RETRY_AFTER_MS) {
      const refresh = this.refresh();
      if (!this.table) await refresh;
    }
    if (!this.table || this.fetchedAt === undefined) return { source: "builtin" };
    return {
      table: this.table,
      source: now - this.fetchedAt <= DAY_MS ? "live" : "saved",
      fetchedAt: new Date(this.fetchedAt).toISOString(),
    };
  }

  /** Lets go of the list, which is thousands of rows, until the next read takes it from the saved file again. */
  release(): void {
    if (this.refreshing) return;
    this.table = undefined;
    this.fetchedAt = undefined;
    this.loaded = false;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }

  private async load(): Promise<void> {
    this.loaded = true;
    try {
      const saved = JSON.parse(await fs.readFile(this.options.path, "utf8")) as Partial<Saved>;
      const at = typeof saved.fetchedAt === "string" ? Date.parse(saved.fetchedAt) : Number.NaN;
      if (saved.version !== 1 || Number.isNaN(at) || typeof saved.prices !== "object" || saved.prices === null) return;
      this.table = new Map(Object.entries(saved.prices));
      this.fetchedAt = at;
    } catch {
      // Nothing saved yet, or a file from another version: fetch a new one.
    }
  }

  private refresh(): Promise<void> {
    this.refreshing ??= this.fetchList()
      .then(async (table) => {
        if (!table) {
          this.lastFailure = this.now();
          return;
        }
        this.table = table;
        this.fetchedAt = this.now();
        const saved: Saved = {
          version: 1,
          fetchedAt: new Date(this.fetchedAt).toISOString(),
          prices: Object.fromEntries(table),
        };
        await writeFileAtomic(this.options.path, JSON.stringify(saved)).catch(() => undefined);
      })
      .finally(() => {
        this.refreshing = undefined;
      });
    return this.refreshing;
  }

  private async fetchList(): Promise<PriceTable | undefined> {
    for (const [url, accept] of [
      [LITELLM_PRICES_URL, "application/json"],
      [LITELLM_PRICES_API_URL, "application/vnd.github.raw+json"],
    ] as const) {
      const table = await this.fetchOne(url, accept);
      if (table) return table;
    }
    return undefined;
  }

  private async fetchOne(url: string, accept: string): Promise<PriceTable | undefined> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), FETCH_TIMEOUT_MS);
    try {
      const fetcher: Fetch = this.options.fetch ?? ((target, init) => fetch(target, init));
      const response = await fetcher(url, {
        headers: { accept, "user-agent": "zli-usage" },
        signal: controller.signal,
      });
      if (!response.ok) return undefined;
      const table = parseLiteLlmPrices(await response.json());
      // A list this small is a broken or truncated reply, not LiteLLM's.
      return table.size >= 50 ? table : undefined;
    } catch {
      return undefined;
    } finally {
      clearTimeout(timer);
    }
  }
}
