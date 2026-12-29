import {
  BrowserProfileId,
  BrowserTabId,
  BrowserTabProjection,
  BrowserViewport,
  ChatSwitchAction,
  ChatSwitchAnswer,
  ChatSwitchSummary,
  EnvironmentId,
  MobileDevice,
  MobilePanelInput,
  MobileProposal,
  MobileProposalIdInput,
  PhoneRunAnswer,
  PhoneRunGroup,
  ScratchAnswer,
  ThreadActivityProjection,
  ThreadId,
  WorktreeId,
} from "@zli-v2/contracts";
import * as z from "zod";

export const REMOTE_PROTOCOL_VERSION = 1 as const;

/** The WebSocket path the desktop gateway answers on. */
export const REMOTE_PATH = "/remote";

/** 32 bytes as unpadded base64url: X25519 keys, MACs, secrets, and credentials. */
export const Key32 = z.string().regex(/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u);
/** 16 random bytes as unpadded base64url: pairing and device ids. */
export const Id16 = z.string().regex(/^[A-Za-z0-9_-]{21}[AQgw]$/u);

export const DeviceName = z.string().trim().min(1).max(60);

/** IPv4 addresses and host names. The gateway lists IPv4 LAN addresses only. */
export const RemoteHost = z
  .string()
  .min(1)
  .max(253)
  .regex(/^[A-Za-z0-9.-]+$/u);

/** Where a desktop can be reached through a relay. The URL comes from the pairing code, not from code. */
export const RelayRoute = z.object({
  url: z
    .string()
    .url()
    .startsWith("wss://")
    .refine((value) => {
      // new URL throws on garbage that .url() already flagged, and zod still runs this refine.
      try {
        const parsed = new URL(value);
        return parsed.search === "" && parsed.hash === "" && parsed.username === "" && parsed.password === "";
      } catch {
        return false;
      }
    }, "The relay URL can't carry a query, fragment, or credentials."),
  room: Id16,
});
export type RelayRoute = z.infer<typeof RelayRoute>;

export const ClientHello = z.discriminatedUnion("mode", [
  z.object({
    type: z.literal("hello"),
    protocol: z.literal(REMOTE_PROTOCOL_VERSION),
    mode: z.literal("pair"),
    pairingId: Id16,
    clientStatic: Key32,
    clientEphemeral: Key32,
    proof: Key32,
  }),
  z.object({
    type: z.literal("hello"),
    protocol: z.literal(REMOTE_PROTOCOL_VERSION),
    mode: z.literal("resume"),
    deviceId: Id16,
    clientStatic: Key32,
    clientEphemeral: Key32,
    proof: Key32,
  }),
]);
export type ClientHello = z.infer<typeof ClientHello>;

export const ServerWelcome = z.object({
  type: z.literal("welcome"),
  protocol: z.literal(REMOTE_PROTOCOL_VERSION),
  serverEphemeral: Key32,
  proof: Key32,
});
export type ServerWelcome = z.infer<typeof ServerWelcome>;

/** An Expo push token, the address Expo's push service delivers to. */
export const PushToken = z
  .string()
  .max(200)
  .regex(/^Expo(?:nent)?PushToken\[[A-Za-z0-9_-]+\]$/u);

export const PushPlatform = z.enum(["ios", "android"]);
export type PushPlatform = z.infer<typeof PushPlatform>;
export const NotificationContent = z.enum(["private", "detailed", "off"]);
export type NotificationContent = z.infer<typeof NotificationContent>;

/** Which agent alerts a phone wants, as set in its Settings > Notifications. */
export const AlertChoices = z.object({
  /** Approvals and questions. */
  needsYou: z.boolean(),
  finished: z.boolean(),
  /** Failed or stopped. */
  failed: z.boolean(),
});
export type AlertChoices = z.infer<typeof AlertChoices>;

/** Whether the phone wants an alert of this kind. A phone from before the choices were sent wants all. */
export function alertWanted(
  kind: "approval" | "question" | "finished" | "failed" | "stopped",
  choices: AlertChoices | undefined,
): boolean {
  if (!choices) return true;
  if (kind === "approval" || kind === "question") return choices.needsYou;
  return kind === "finished" ? choices.finished : choices.failed;
}

export const PRIVATE_PREVIEW = { title: "ZLI", body: "Open ZLI to see the update." } as const;

export function notificationPreview(
  alert: {
    title: string;
    body: string;
    state?: string;
    threadId?: string;
    page?: string;
    machine?: { id: string; name: string };
  },
  content: NotificationContent = "private",
) {
  if (content === "off") return undefined;
  if (content !== "detailed") return PRIVATE_PREVIEW;
  return {
    title: alert.title,
    body: alert.body,
    ...(alert.state ? { subtitle: alert.state } : {}),
    ...(alert.threadId
      ? {
          data: {
            threadId: alert.threadId,
            ...(alert.page ? { page: alert.page } : {}),
            ...(alert.machine ? { machineId: alert.machine.id, machineName: alert.machine.name } : {}),
          },
        }
      : {}),
  };
}

/** Pointer, scroll, and keyboard events forwarded from a phone to a streamed desktop browser tab. */
export const BrowserInputEvent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.enum(["mouseDown", "mouseMove", "mouseUp"]),
    x: z.number().min(0).max(16_384),
    y: z.number().min(0).max(16_384),
    button: z.enum(["left", "right", "middle"]).default("left"),
    clickCount: z.number().int().min(0).max(4).default(1),
  }),
  z.object({
    kind: z.literal("wheel"),
    x: z.number().min(0).max(16_384),
    y: z.number().min(0).max(16_384),
    deltaX: z.number().min(-10_000).max(10_000),
    deltaY: z.number().min(-10_000).max(10_000),
  }),
  z.object({
    kind: z.literal("text"),
    text: z.string().min(1).max(4_096),
  }),
  z.object({
    kind: z.enum(["keyDown", "keyUp"]),
    key: z.string().min(1).max(64),
    code: z.string().max(64).optional(),
  }),
]);
export type BrowserInputEvent = z.infer<typeof BrowserInputEvent>;

/** Why a loopback preview tunnel stream closed. */
export const TunnelCloseReason = z.enum(["eof", "port-refused", "disabled", "limit", "error"]);
export type TunnelCloseReason = z.infer<typeof TunnelCloseReason>;

/** Identifier for one tunneled TCP stream inside a mobile session. */
export const TunnelStreamId = z.string().min(1).max(64);
/** Base64-encoded TCP payload chunk (up to ~64 KiB raw). */
export const TunnelChunk = z.string().max(90_000);

/** The id a phone knows another machine by. The desktop makes it up, because its own ids can name a host. */
export const PhoneMachineId = z.string().min(1).max(200);

/** A chat on another machine, as a phone lists it. */
export const PhoneMachineChat = z.object({
  threadId: ThreadId,
  title: z.string().min(1).max(120),
  provider: z.string().min(1).max(100),
  /** The project's name. */
  project: z.string().max(120).optional(),
  branch: z.string().max(200).optional(),
  status: z.string().min(1).max(40),
  /** It waits for the person to allow something or answer a question. */
  needsYou: z.boolean(),
  /** What it asks, does or said last, on one line. */
  text: z.string().max(200).optional(),
  lastAt: z.string().max(40).optional(),
});
export type PhoneMachineChat = z.infer<typeof PhoneMachineChat>;

export const MAX_PHONE_MACHINES = 12;
export const MAX_PHONE_MACHINE_CHATS = 50;

/** Another machine the desktop is connected to. It carries no address, sign-in or cloud id. */
export const PhoneMachine = z.object({
  id: PhoneMachineId,
  name: z.string().min(1).max(80),
  /** Unset by a desktop from before it said so. */
  kind: z.enum(["computer", "server", "sandbox"]).optional(),
  state: z.enum(["connected", "connecting", "offline"]),
  chats: z.array(PhoneMachineChat).max(MAX_PHONE_MACHINE_CHATS),
});
export type PhoneMachine = z.infer<typeof PhoneMachine>;

/** The largest document a phone sends. As base64 inside one frame it stays under the gateway's 8 MB frame limit. */
export const MAX_PHONE_FILE_BYTES = 5 * 1024 * 1024;
const MAX_PHONE_FILE_CHARS = Math.ceil(MAX_PHONE_FILE_BYTES / 3) * 4;

export const SavedFileAnswer = z.union([
  z.object({ path: z.string().min(1).max(4_000) }),
  z.object({ error: z.string().min(1).max(2_000) }),
]);
export type SavedFileAnswer = z.infer<typeof SavedFileAnswer>;

/** The most proposals a phone is sent; an agent may only have a few waiting anyway. */
export const MAX_PHONE_PROPOSALS = 100;

/** How a proposal stands after the person answered it from the phone, or why the answer was not used. */
export const ProposalAnswer = z.union([
  z.object({ proposal: MobileProposal }),
  z.object({ error: z.string().min(1).max(2_000) }),
]);
export type ProposalAnswer = z.infer<typeof ProposalAnswer>;

/** Encrypted messages from the phone that the gateway answers itself instead of passing on. */
export const ClientControl = z.discriminatedUnion("type", [
  z.object({ type: z.literal("gateway.pair"), deviceName: DeviceName }),
  z.object({ type: z.literal("gateway.auth"), credential: Key32 }),
  /** The phone forgets this desktop and asks it to forget the phone too. */
  z.object({ type: z.literal("gateway.unpair") }),
  z.object({
    type: z.literal("gateway.push"),
    token: PushToken.nullable(),
    platform: PushPlatform,
    content: NotificationContent.optional(),
    // Older desktops ignore privateToken and clear their detailed registration on token: null.
    privateToken: PushToken.optional(),
    /** Sent by phones that can also open an alert about a chat on another machine. */
    alerts: AlertChoices.optional(),
  }),
  /**
   * The app left the screen and the system is about to suspend it, so this connection will not show
   * alerts even though it may look open for a while longer.
   */
  z.object({ type: z.literal("gateway.away"), away: z.boolean() }),
  /** The phone shows waiting agent switches, so the desktop keeps it posted from now on. */
  z.object({ type: z.literal("gateway.switches.follow") }),
  /** Makes, changes or drops a waiting agent switch. The desktop answers with gateway.switch.answer. */
  z.object({ type: z.literal("gateway.switch"), requestId: z.string().min(1).max(200), request: ChatSwitchAction }),
  /** The phone lists best-of runs, so the desktop keeps it posted from now on. Answered with gateway.runs. */
  z.object({ type: z.literal("gateway.runs.follow") }),
  /**
   * Starts a chat's message in several agents at once, each in its own worktree. Loose on purpose: the gateway checks
   * it against PhoneRunAction and answers what is wrong in gateway.runs.answer, instead of closing the connection.
   */
  z.object({
    type: z.literal("gateway.runs.start"),
    requestId: z.string().min(1).max(200),
    threadId: z.string(),
    prompt: z.string(),
    runs: z.array(z.object({ provider: z.string(), model: z.string().optional() })),
  }),
  /** Keeps one run of a group and deletes the others. Answered with gateway.runs.answer. */
  z.object({
    type: z.literal("gateway.runs.keep"),
    requestId: z.string().min(1).max(200),
    groupId: z.string(),
    threadId: z.string(),
  }),
  /** Asks for the project of chats without a project, adding it when it is missing. Answered with gateway.scratch. */
  z.object({ type: z.literal("gateway.scratch.ensure"), requestId: z.string().min(1).max(200) }),
  /**
   * A document for the next message. The desktop keeps it and answers with its path in gateway.file.saved, and the
   * message names that path, the same as a file picked on the desktop. Only sent when gateway.ready says `files`.
   */
  z.object({
    type: z.literal("gateway.file.save"),
    requestId: z.string().min(1).max(200),
    name: z.string().min(1).max(255),
    dataBase64: z.string().min(1).max(MAX_PHONE_FILE_CHARS),
  }),
  /** The phone shows what agents ask to run, so the desktop keeps it posted from now on. Answered with gateway.proposals. */
  z.object({ type: z.literal("gateway.proposals.follow") }),
  /** Runs or dismisses a proposal. It names only the proposal, so what runs is what the desktop holds. */
  z.object({
    type: z.literal("gateway.proposal.answer"),
    requestId: z.string().min(1).max(200),
    proposalId: MobileProposalIdInput.shape.proposalId,
    answer: z.enum(["run", "dismiss"]),
  }),
  /** The phone lists chats on the desktop's other machines. Answered with gateway.machines, now and when they change. */
  z.object({ type: z.literal("gateway.machines.follow") }),
  /**
   * Turns this connection into one to another machine's chats. Sent before the runtime hello, only to a desktop whose
   * gateway.ready says `machines`. The desktop answers gateway.machine.closed and closes when it cannot.
   */
  z.object({ type: z.literal("gateway.machine.open"), machineId: PhoneMachineId }),
  /**
   * Sent now and then over the relay while the phone is online, so the relay sees the phone is still there. The gateway
   * reads it and answers nothing. Only sent to a desktop whose gateway.ready says `keepalive`.
   */
  z.object({ type: z.literal("gateway.keepalive") }),
  /**
   * Asks for the light feed: large frames compressed, and tool steps only for `threads` and for steps still running.
   * Sent before the runtime hello, and only to a desktop whose gateway.ready says `slim`.
   */
  z.object({ type: z.literal("gateway.slim"), threads: z.array(ThreadId).max(8) }),
  /** The phone opened a chat and needs its steps. Answered with gateway.steps. Only on the light feed. */
  z.object({ type: z.literal("gateway.steps"), threadId: ThreadId }),
  z.object({
    type: z.literal("gateway.devices"),
    request: z.discriminatedUnion("op", [
      z.object({ op: z.literal("list") }),
      z.object({ op: z.literal("stop") }),
      z.object({
        op: z.enum(["boot", "shutdown", "watch", "take", "release", "stills"]),
        deviceId: MobileDevice.shape.deviceId,
      }),
      z.object({ op: z.literal("input"), input: MobilePanelInput }),
    ]),
  }),
  /** Lists desktop browser tabs (all or for one worktree) and subscribes to tab updates. */
  z.object({ type: z.literal("gateway.browser.list"), worktreeId: WorktreeId.optional() }),
  /** Opens a new browser tab on the desktop for a worktree. */
  z.object({
    type: z.literal("gateway.browser.open"),
    worktreeId: WorktreeId,
    url: z.string().url().max(4_096).optional(),
    profileId: BrowserProfileId.optional(),
  }),
  /** Closes a desktop browser tab. */
  z.object({ type: z.literal("gateway.browser.close"), browserTabId: BrowserTabId }),
  /** Navigates a desktop browser tab to a URL. */
  z.object({
    type: z.literal("gateway.browser.navigate"),
    browserTabId: BrowserTabId,
    url: z.string().url().max(4_096),
  }),
  /** Runs a history or reload action on a desktop browser tab. */
  z.object({
    type: z.literal("gateway.browser.nav"),
    browserTabId: BrowserTabId,
    action: z.enum(["back", "forward", "reload", "stop"]),
  }),
  /** Starts streaming screencast JPEG frames for one desktop browser tab. */
  z.object({
    type: z.literal("gateway.browser.subscribe"),
    browserTabId: BrowserTabId,
    maxWidth: z.number().int().min(200).max(1920).optional(),
    maxHeight: z.number().int().min(200).max(1920).optional(),
    quality: z.number().int().min(20).max(95).optional(),
    /** The phone answers every frame with gateway.browser.received, so the desktop sends no faster than it can show them. */
    paced: z.boolean().optional(),
  }),
  /** The phone has read one frame of a paced stream. Only sent to a desktop whose gateway.ready says browserPhone. */
  z.object({ type: z.literal("gateway.browser.received"), browserTabId: BrowserTabId }),
  /**
   * Lays a watched page out at the phone's own size, or back at the desktop's with null. The desktop undoes it when the
   * phone stops watching. Also only for a desktop that says browserPhone.
   */
  z.object({
    type: z.literal("gateway.browser.fit"),
    browserTabId: BrowserTabId,
    viewport: BrowserViewport.nullable(),
  }),
  /** Stops streaming frames for a desktop browser tab. */
  z.object({ type: z.literal("gateway.browser.unsubscribe"), browserTabId: BrowserTabId }),
  /** Forwards a pointer, scroll, or keyboard event to a desktop browser tab. */
  z.object({ type: z.literal("gateway.browser.input"), browserTabId: BrowserTabId, event: BrowserInputEvent }),
  /** Opens a raw TCP tunnel to 127.0.0.1:<port> (fallback ::1) on the desktop. */
  z.object({
    type: z.literal("gateway.tunnel.open"),
    streamId: TunnelStreamId,
    port: z.number().int().min(1).max(65_535),
  }),
  /** Sends raw TCP bytes (base64) into an open loopback preview tunnel stream. */
  z.object({ type: z.literal("gateway.tunnel.data"), streamId: TunnelStreamId, data: TunnelChunk }),
  /** Closes an open loopback preview tunnel stream. */
  z.object({ type: z.literal("gateway.tunnel.close"), streamId: TunnelStreamId }),
]);
export type ClientControl = z.infer<typeof ClientControl>;

export function registeredPush(control: Extract<ClientControl, { type: "gateway.push" }>) {
  const { token, platform, content, privateToken } = control;
  const alerts = control.alerts ? { alerts: control.alerts } : {};
  if (content === "off") return undefined;
  if (privateToken) return { token: privateToken, platform, content: "private" as const, ...alerts };
  return token ? { token, platform, ...(content ? { content } : {}), ...alerts } : undefined;
}

export const ServerControl = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("gateway.devices"),
    event: z.discriminatedUnion("kind", [
      z.object({ kind: z.literal("list"), devices: z.array(MobileDevice) }),
      z.object({ kind: z.literal("error"), message: z.string() }),
      z.object({
        kind: z.literal("video"),
        deviceId: z.string(),
        codec: z.string(),
        width: z.number(),
        height: z.number(),
      }),
      z.object({
        kind: z.literal("frame"),
        deviceId: z.string(),
        data: z.string(),
        key: z.boolean(),
        timestamp: z.number(),
      }),
      z.object({
        kind: z.literal("still"),
        deviceId: z.string(),
        data: z.string(),
        width: z.number(),
        height: z.number(),
      }),
      z.object({ kind: z.literal("ended"), deviceId: z.string(), reason: z.string() }),
    ]),
  }),
  z.object({ type: z.literal("gateway.paired"), deviceId: Id16, credential: Key32 }),
  /**
   * The desktop holds a pairing that came through the relay until the person there allows it. Sent again now and then
   * while it waits, so the relay does not close the quiet connection. Only phones that can use the relay ever see it.
   */
  z.object({
    type: z.literal("gateway.waiting"),
    reason: z.literal("approval"),
    /** The phone may answer each of these with gateway.keepalive. Older desktops close the pairing on it. */
    keepalive: z.boolean().optional(),
  }),
  /**
   * The desktop did not allow that pairing: the person refused it, or nobody answered in time. Sent sealed just before
   * the close, because a close code that crossed the relay is not authenticated and older relays replaced it with 1000.
   */
  z.object({ type: z.literal("gateway.denied"), reason: z.enum(["refused", "expired"]) }),
  z.object({
    type: z.literal("gateway.ready"),
    desktopName: z.string().min(1).max(80),
    environmentId: EnvironmentId,
    /** The addresses the desktop listens on now, so the phone can follow a changed LAN address. */
    hosts: z.array(RemoteHost).max(8),
    port: z.number().int().min(1).max(65_535),
    /** The gateway takes gateway.push and gateway.away. Older desktops close the connection on them. */
    push: z.boolean().optional(),
    /** The gateway takes gateway.switch and gateway.switches.follow. Older desktops close the connection on them. */
    switches: z.boolean().optional(),
    /** The gateway takes gateway.runs.*. Older desktops close the connection on them. */
    runs: z.boolean().optional(),
    /** The gateway takes gateway.scratch.ensure. Older desktops close the connection on it. */
    scratch: z.boolean().optional(),
    /** The gateway takes gateway.file.save. Older desktops close the connection on it. */
    files: z.boolean().optional(),
    /** The gateway takes gateway.proposals.follow and gateway.proposal.answer. Older desktops close the connection on them. */
    proposals: z.boolean().optional(),
    /** gateway.switch takes the `prompts` action. Older desktops close the connection on it. */
    prompts: z.boolean().optional(),
    /** The gateway takes gateway.machines.follow and gateway.machine.open. Left out while the person has it off. */
    machines: z.boolean().optional(),
    /** The gateway takes gateway.keepalive. Older desktops close the connection on it. */
    keepalive: z.boolean().optional(),
    /** The gateway takes gateway.slim and gateway.steps. Older desktops close the connection on them. */
    slim: z.boolean().optional(),
    devices: z.boolean().optional(),
    /** The gateway supports gateway.browser.* tab listing, control, and CDP screencast streaming. */
    browser: z.boolean().optional(),
    /** The gateway takes gateway.browser.received and .fit. Without it a phone must not send them: older desktops hang up. */
    browserPhone: z.boolean().optional(),
    /** The gateway supports gateway.tunnel.* and loopback preview tunneling is enabled on this host. */
    previewTunnel: z.boolean().optional(),
    /**
     * Where the phone reaches this desktop through the relay, so a phone paired before the relay was on (or before its
     * room changed) learns the route. Null means the relay is off. Older desktops leave it out, and the phone keeps what
     * it has.
     */
    relay: RelayRoute.nullable().optional(),
  }),
  /** One chat's tool steps as they stood right after the event `sequence`. */
  z.object({
    type: z.literal("gateway.steps"),
    threadId: ThreadId,
    sequence: z.number().int().nonnegative(),
    activities: z.array(ThreadActivityProjection),
  }),
  /** Current desktop browser tabs. */
  z.object({
    type: z.literal("gateway.browser.tabs"),
    tabs: z.array(BrowserTabProjection),
  }),
  /** One JPEG frame from a streamed desktop browser tab. */
  z.object({
    type: z.literal("gateway.browser.frame"),
    browserTabId: BrowserTabId,
    data: z.string(),
    mimeType: z.literal("image/jpeg"),
    width: z.number().int().positive(),
    height: z.number().int().positive(),
    /** The part of the picture's width and height the page fills, from its top left, when the desktop shrank it. */
    filled: z.number().positive().max(1).optional(),
    seq: z.number().int().nonnegative(),
  }),
  /** What a tap on a streamed page left focused, so the phone can open its keyboard. Only sent to a paced phone. */
  z.object({
    type: z.literal("gateway.browser.focus"),
    browserTabId: BrowserTabId,
    editable: z.boolean(),
    /** A password, which the phone must not show while it is typed. */
    secret: z.boolean(),
  }),
  /** A browser control or stream error on the desktop. */
  z.object({
    type: z.literal("gateway.browser.error"),
    browserTabId: BrowserTabId.optional(),
    message: z.string().min(1).max(500),
  }),
  /** The desktop established the loopback TCP tunnel stream. */
  z.object({ type: z.literal("gateway.tunnel.opened"), streamId: TunnelStreamId }),
  /** Raw TCP bytes (base64) read from the desktop loopback service. */
  z.object({ type: z.literal("gateway.tunnel.data"), streamId: TunnelStreamId, data: TunnelChunk }),
  /** The desktop loopback TCP tunnel stream closed or was refused. */
  z.object({
    type: z.literal("gateway.tunnel.closed"),
    streamId: TunnelStreamId,
    reason: TunnelCloseReason.optional(),
    message: z.string().max(300).optional(),
  }),
]);
export type ServerControl = z.infer<typeof ServerControl>;
export type DeviceRequest = Extract<ClientControl, { type: "gateway.devices" }>["request"];
export type DeviceEvent = Extract<ServerControl, { type: "gateway.devices" }>["event"];

/**
 * What the gateway sends a phone after gateway.ready, and only to one that asked: phones made before these messages
 * close the connection on them.
 */
export const ServerUpdate = z.discriminatedUnion("type", [
  z.object({ type: z.literal("gateway.switches"), switches: z.array(ChatSwitchSummary) }),
  z.object({
    type: z.literal("gateway.switch.answer"),
    requestId: z.string().min(1).max(200),
    answer: ChatSwitchAnswer,
  }),
  z.object({ type: z.literal("gateway.runs"), groups: z.array(PhoneRunGroup) }),
  z.object({
    type: z.literal("gateway.runs.answer"),
    requestId: z.string().min(1).max(200),
    answer: PhoneRunAnswer,
  }),
  z.object({ type: z.literal("gateway.scratch"), requestId: z.string().min(1).max(200), answer: ScratchAnswer }),
  z.object({ type: z.literal("gateway.file.saved"), requestId: z.string().min(1).max(200), answer: SavedFileAnswer }),
  /** Every command or file change agents wait on. */
  z.object({ type: z.literal("gateway.proposals"), proposals: z.array(MobileProposal).max(MAX_PHONE_PROPOSALS) }),
  z.object({
    type: z.literal("gateway.proposal.answered"),
    requestId: z.string().min(1).max(200),
    answer: ProposalAnswer,
  }),
  z.object({ type: z.literal("gateway.machines"), machines: z.array(PhoneMachine).max(MAX_PHONE_MACHINES) }),
  /** Why the connection to another machine is about to close, sent sealed because a close carries only a code. */
  z.object({ type: z.literal("gateway.machine.closed"), message: z.string().min(1).max(300) }),
]);
export type ServerUpdate = z.infer<typeof ServerUpdate>;

export function isControlType(type: unknown): boolean {
  return typeof type === "string" && type.startsWith("gateway.");
}

/** WebSocket close codes the gateway uses, so the phone can tell what to do next. */
export const RemoteCloseCode = {
  /** A frame failed to decrypt, arrived out of order, or did not parse. */
  protocol: 4000,
  /** The hello proof did not verify. */
  handshake: 4001,
  /** The phone is not paired, was revoked, or its credential did not match. */
  notPaired: 4003,
  /** The pairing code is unknown, expired, or already used. */
  pairingCode: 4004,
  /** The person at the desktop did not allow a pairing that came through the relay, or did not answer in time. */
  pairingDenied: 4005,
  /** Too many attempts from this address. */
  rateLimited: 4029,
  /** The relay has no desktop for this room, or the desktop did not dial back in time. */
  desktopOffline: 4404,
  /** The relay closes a desktop's control socket with this when another desktop claims the room. */
  replaced: 4409,
  /** The desktop runtime is not reachable yet. */
  tryAgain: 1013,
} as const;
