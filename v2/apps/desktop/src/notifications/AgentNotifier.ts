import {
  type AlertProjection,
  type AlertState,
  alertState,
  detectAgentAlerts,
  waitingAgentCount,
} from "./agentAlerts.js";
import type { NotificationSettings } from "./notificationSettings.js";

/** The Electron calls the notifier makes, injected so the decisions can be tested without a window. */
export type NotifierHost = {
  show(notification: { title: string; body: string; silent: boolean; sessionId?: string }, onClick: () => void): void;
  setBadgeCount(count: number): void;
  /** Draws attention to the window in the taskbar or dock until it is focused. */
  flashFrame(flash: boolean): void;
  isFocused(): boolean;
  /** Brings the window forward and selects the session, or opens the page of Buddies the id stands for. */
  activate(sessionId: string): void;
  /** Brings the window forward and opens Settings at a connector, a catalog id or a server name. */
  openConnector(connectorId: string): void;
  /** Brings the window forward and opens a chat on another machine, or only the machine without one. */
  activateRemote(machineId: string, threadId: string | undefined): void;
  /** Brings the window forward. */
  focusWindow(): void;
};

const MAX_REMEMBERED_KEYS = 500;

export class AgentNotifier {
  private state: AlertState | undefined;
  private viewing = new Set<string>();
  private readonly notified = new Set<string>();
  private badge: number | undefined;
  private latest: AlertProjection | undefined;
  private readonly remotes = new Map<string, { state: AlertState; waiting: number }>();
  private readonly remoteViewing = new Map<string, ReadonlySet<string>>();
  /** The other machine shown in place of this computer's chats. */
  private front: string | undefined;

  constructor(
    private readonly host: NotifierHost,
    private readonly settings: () => NotificationSettings,
  ) {}

  /** Sessions whose tiles are on screen, or the open page of Buddies. Their alerts are skipped while the window has focus. */
  setViewing(sessionIds: readonly string[]): void {
    this.viewing = new Set(sessionIds);
  }

  /** The same for the page of another machine, which stays loaded while something else is shown. */
  setRemoteViewing(machineId: string, sessionIds: readonly string[]): void {
    this.remoteViewing.set(machineId, new Set(sessionIds));
  }

  setFront(machineId: string | undefined): void {
    this.front = machineId;
  }

  /** A change on another machine. The person hears about its agents just as about the ones here. */
  updateRemote(machineId: string, label: string, projection: AlertProjection): void {
    const previous = this.remotes.get(machineId)?.state;
    this.remotes.set(machineId, { state: alertState(projection), waiting: waitingAgentCount(projection) });
    const settings = this.settings();
    this.countWaiting();
    if (!previous || !settings.enabled) return;
    const focused = this.host.isFocused();
    let flash = false;
    for (const alert of detectAgentAlerts(previous, projection)) {
      const key = `${machineId}:${alert.key}`;
      if (this.notified.has(key)) continue;
      this.remember(key);
      const shown = this.front === machineId && this.remoteViewing.get(machineId)?.has(alert.sessionId);
      if (focused && shown) continue;
      const thread = projection.threads.find((item) => (item.sessionId ?? item.threadId) === alert.sessionId);
      const body = [`On ${label}`, alert.body].filter(Boolean).join(" · ");
      this.host.show({ title: alert.title, body, silent: !settings.sound }, () =>
        this.host.activateRemote(machineId, thread?.threadId),
      );
      if (!focused && (alert.kind === "approval" || alert.kind === "user-input")) flash = true;
    }
    if (flash) this.host.flashFrame(true);
  }

  forgetRemote(machineId: string): void {
    this.remotes.delete(machineId);
    this.remoteViewing.delete(machineId);
    this.countWaiting();
  }

  /** Something about another machine itself, such as a service that will not keep it awake. */
  machineNotice(machineId: string, notice: { title: string; body: string }): void {
    const settings = this.settings();
    if (!settings.enabled) return;
    this.host.show({ ...notice, silent: !settings.sound }, () => this.host.activateRemote(machineId, undefined));
  }

  update(projection: AlertProjection): void {
    this.latest = projection;
    const previous = this.state;
    this.state = alertState(projection);
    const settings = this.settings();
    this.countWaiting();
    if (!previous || !settings.enabled) return;
    const focused = this.host.isFocused();
    let flash = false;
    for (const alert of detectAgentAlerts(previous, projection)) {
      if (this.notified.has(alert.key)) continue;
      this.remember(alert.key);
      if (focused && this.front === undefined && this.viewing.has(alert.sessionId)) continue;
      this.host.show(
        { title: alert.title, body: alert.body, silent: !settings.sound, sessionId: alert.sessionId },
        () => this.host.activate(alert.sessionId),
      );
      if (!focused && (alert.kind === "approval" || alert.kind === "user-input")) flash = true;
    }
    if (flash) this.host.flashFrame(true);
  }

  /** An agent asked the person to connect a service. Shown even while the window has focus. */
  connectorRequest(request: { title: string; body: string; connectorId: string }): void {
    const settings = this.settings();
    if (!settings.enabled) return;
    this.host.show({ title: request.title, body: request.body, silent: !settings.sound }, () =>
      this.host.openConnector(request.connectorId),
    );
  }

  /**
   * An agent waits for the person to let it reach another project. The window shows the question, so
   * this only draws attention while the window is in the background.
   */
  reachRequest(request: { title: string; body: string }): void {
    const settings = this.settings();
    if (!settings.enabled || this.host.isFocused()) return;
    this.host.show({ title: request.title, body: request.body, silent: !settings.sound }, () =>
      this.host.focusWindow(),
    );
    this.host.flashFrame(true);
  }

  windowFocused(): void {
    this.host.flashFrame(false);
  }

  settingsChanged(): void {
    const settings = this.settings();
    this.countWaiting();
    if (!settings.enabled) this.host.flashFrame(false);
  }

  private countWaiting(): void {
    if (!this.settings().enabled) {
      this.syncBadge(0);
      return;
    }
    let waiting = this.latest ? waitingAgentCount(this.latest) : 0;
    for (const remote of this.remotes.values()) waiting += remote.waiting;
    this.syncBadge(waiting);
  }

  private syncBadge(count: number): void {
    if (count === this.badge) return;
    this.badge = count;
    this.host.setBadgeCount(count);
  }

  private remember(key: string): void {
    this.notified.add(key);
    if (this.notified.size <= MAX_REMEMBERED_KEYS) return;
    const oldest = this.notified.values().next().value;
    if (oldest !== undefined) this.notified.delete(oldest);
  }
}
