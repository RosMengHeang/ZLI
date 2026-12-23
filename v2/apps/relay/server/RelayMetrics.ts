import type { RoomMetrics } from "../src/RelayRoom.js";

function sampleProcess() {
  const cpu = process.cpuUsage();
  return {
    timeMs: performance.now(),
    cpuUs: cpu.user + cpu.system,
    rssBytes: process.memoryUsage.rss(),
    memoryLimitBytes: process.constrainedMemory() || 1024 ** 3,
  };
}

export class RelayMetrics implements RoomMetrics {
  refusedUpgrades = 0;
  refusedPhones = 0;
  #unanswered = 0;
  #successes = 0;
  #reconnects = 0;
  #totalReplyMs = 0;
  #previous: ReturnType<typeof sampleProcess>;

  constructor(initial = sampleProcess()) {
    this.#previous = initial;
  }

  desktopReplaced(): void {
    this.#reconnects += 1;
  }

  firstReply(elapsedMs: number): void {
    this.#successes += 1;
    this.#totalReplyMs += Math.max(0, elapsedMs);
  }

  unanswered(): void {
    this.#unanswered += 1;
  }

  take(activeConnections: number, maxConnections: number, current = sampleProcess()) {
    const elapsed = current.timeMs - this.#previous.timeMs;
    const cpuPercent = elapsed > 0 ? Math.round((current.cpuUs - this.#previous.cpuUs) / (elapsed * 10)) : 0;
    const sessionFailures = this.refusedPhones + this.#unanswered;
    const outcomes = sessionFailures + this.#successes;
    const meanFirstReplyMs = this.#successes ? Math.round(this.#totalReplyMs / this.#successes) : null;
    const warnings: string[] = [];
    if (activeConnections >= maxConnections * 0.8) warnings.push("connections");
    if (current.rssBytes >= current.memoryLimitBytes * 0.8) warnings.push("memory");
    if (cpuPercent >= 80) warnings.push("cpu");
    if (outcomes >= 10 && sessionFailures >= outcomes * 0.2) warnings.push("failures");
    if (meanFirstReplyMs !== null && meanFirstReplyMs >= 3000) warnings.push("slow_reply");
    const report = {
      event: "relay_metrics",
      windowMs: Math.round(elapsed),
      activeConnections,
      maxConnections,
      refusedUpgrades: this.refusedUpgrades,
      sessionSuccesses: this.#successes,
      sessionFailures,
      refusedPhones: this.refusedPhones,
      desktopReconnects: this.#reconnects,
      meanFirstReplyMs,
      cpuPercent,
      rssBytes: current.rssBytes,
      memoryLimitBytes: current.memoryLimitBytes,
      warnings,
    };
    this.#previous = current;
    this.refusedUpgrades = 0;
    this.refusedPhones = 0;
    this.#unanswered = 0;
    this.#successes = 0;
    this.#reconnects = 0;
    this.#totalReplyMs = 0;
    return report;
  }
}
