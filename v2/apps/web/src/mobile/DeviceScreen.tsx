import type { MobileDevice, MobilePanelInput, MobileStreamEvent, MobileStreamInfo } from "@zli-v2/contracts";
import {
  type ClipboardEvent,
  type KeyboardEvent,
  type PointerEvent,
  useCallback,
  useEffect,
  useRef,
  useState,
} from "react";

import type { MobileBridge } from "../runtime/bridge.js";
import { Button } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { EmptyState, LoadingState } from "../ui/Pane.js";
import { DeviceFrame } from "./DeviceFrame.js";
import { deviceSkin, type SideButtonName, skinGeometry } from "./deviceSkin.js";
import {
  errorText,
  framePoint,
  isPasteShortcut,
  keyInput,
  type ScreenMode,
  sendTextInput,
  type TouchStep,
  wheelPixels,
  wheelSwipe,
} from "./mobile.js";
import type { Zoom } from "./useDeviceZoom.js";

type Size = { width: number; height: number };
type Point = { x: number; y: number };

/** How often the panel asks for a screenshot itself when this computer cannot decode the video. */
const CLIENT_STILL_MS = 1_000;
/** Wheel events this close together scroll as one swipe. */
const WHEEL_BURST_MS = 120;
const WHEEL_STEP_MS = 16;
/** What a browser reports for one notch of a mouse wheel, in pixels. */
const WHEEL_NOTCH_PX = 100;
const MAX_NOTCHES = 16;
/** The finger rests at the end of a wheel swipe before lifting, so Android scrolls by the distance and does not fling. */
const WHEEL_SETTLE_MS = 60;
/** Screenshot mode swipes with adb, which takes the time between press and release as the swipe's duration. */
const WHEEL_STILLS_HOLD_MS = 250;
/**
 * How long Mod+V waits for the browser's own paste event before reading the clipboard itself. Without an Edit
 * menu, macOS never turns Cmd+V into a paste event.
 */
const PASTE_FALLBACK_MS = 100;

/**
 * The live screen of one running device. Android arrives as H.264 decoded with WebCodecs; iOS, and Android
 * when scrcpy could not start, arrives as screenshots. Pointer and keyboard input go back to the device.
 */
export function DeviceScreen({
  mobile,
  device,
  inputBlocked,
  onBlockedInput,
  onModeChange,
  zoom = "fit",
  showFrame = false,
  onAspect,
}: {
  mobile: MobileBridge;
  device: MobileDevice;
  /** True while an agent holds the device; the person must take over first. */
  inputBlocked: boolean;
  onBlockedInput(): void;
  /** Called with how the screen arrives once the stream says, and with undefined when this view goes away. */
  onModeChange?: ((mode: ScreenMode | undefined) => void) | undefined;
  zoom?: Zoom;
  /** Draws a phone or tablet body around the screen, with side buttons that press the device's own. */
  showFrame?: boolean;
  /** Called with the width over the height of what is drawn, the body when framed, once the size is known. */
  onAspect?: ((aspect: number) => void) | undefined;
}) {
  const deviceId = device.deviceId;
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [info, setInfo] = useState<MobileStreamInfo>();
  const [frame, setFrame] = useState<Size>();
  const [still, setStill] = useState<string>();
  const [ended, setEnded] = useState<string>();
  const [startError, setStartError] = useState<string>();
  const [inputError, setInputError] = useState<string>();
  /** Set when video arrives but this computer cannot decode it, so the panel polls screenshots instead. */
  const [decodeProblem, setDecodeProblem] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  /** The stream's own frame size, which touch positions are measured in while scrcpy carries input. */
  const streamSizeRef = useRef<Size | undefined>(undefined);
  const pointerDownRef = useRef(false);
  /** Holds the device frame, the screen, and the trail; the stage around it scrolls at 100%. */
  const zoomRef = useRef<HTMLDivElement>(null);
  const [screen, setScreen] = useState<HTMLElement | null>(null);
  /** Where a drag started and where the pointer is now, drawn while the screen shows screenshots. */
  const [trail, setTrail] = useState<{ from: Point; to: Point }>();
  const wheelRef = useRef<{ delta: Point; point: Point; size: Size; timer: number } | undefined>(undefined);
  const scrollRef = useRef<{ dx: number; dy: number; point: Point; timer: number } | undefined>(undefined);
  /** The newest video frame that arrived before there was a canvas to draw it on. */
  const heldFrameRef = useRef<VideoFrame | undefined>(undefined);
  const swipesRef = useRef<Promise<void>>(Promise.resolve());
  const pasteFallbackRef = useRef<number | undefined>(undefined);
  const unmountedRef = useRef(false);

  useEffect(() => {
    unmountedRef.current = false;
    return () => {
      unmountedRef.current = true;
      if (wheelRef.current) window.clearTimeout(wheelRef.current.timer);
      wheelRef.current = undefined;
      if (scrollRef.current) window.clearTimeout(scrollRef.current.timer);
      scrollRef.current = undefined;
      window.clearTimeout(pasteFallbackRef.current);
    };
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: attempt restarts the stream after it failed or ended.
  useEffect(() => {
    let disposed = false;
    let decoder: VideoDecoder | undefined;
    let waitingForKey = true;
    let clientStills: number | undefined;
    setInfo(undefined);
    setFrame(undefined);
    setStill(undefined);
    setEnded(undefined);
    setStartError(undefined);
    setDecodeProblem(undefined);
    streamSizeRef.current = undefined;

    const startClientStills = (reason: string) => {
      decoder?.close();
      decoder = undefined;
      setDecodeProblem(reason);
      if (clientStills !== undefined) return;
      const poll = async () => {
        try {
          const shot = await mobile.screenshot(deviceId);
          if (disposed) return;
          setStill(`data:${shot.mimeType};base64,${shot.data}`);
          setFrame({ width: shot.width, height: shot.height });
        } catch {
          // The next poll tries again; a stopped device ends the stream and unmounts this view.
        }
      };
      void poll();
      clientStills = window.setInterval(() => void poll(), CLIENT_STILL_MS);
    };

    const drawFrame = (videoFrame: VideoFrame) => {
      if (disposed) {
        videoFrame.close();
        return;
      }
      const { displayWidth: width, displayHeight: height } = videoFrame;
      setFrame((current) => (current?.width === width && current.height === height ? current : { width, height }));
      const canvas = canvasRef.current;
      if (canvas) {
        paintFrame(canvas, videoFrame);
        return;
      }
      // A device whose screen is still sends no other frame soon, so this one waits for the canvas.
      heldFrameRef.current?.close();
      heldFrameRef.current = videoFrame;
    };

    const configure = (codec: string) => {
      if (clientStills !== undefined) return;
      if (typeof VideoDecoder === "undefined") {
        startClientStills("This computer cannot decode the live video, so the panel shows screenshots.");
        return;
      }
      decoder?.close();
      decoder = new VideoDecoder({
        output: drawFrame,
        error: (cause) => startClientStills(`The live video stopped decoding: ${cause.message}`),
      });
      decoder.configure({ codec, optimizeForLatency: true });
      waitingForKey = true;
    };

    const onEvent = (event: MobileStreamEvent) => {
      if (disposed) return;
      if (event.type === "info") {
        if (event.info.deviceId === deviceId) setInfo(event.info);
        return;
      }
      if (event.deviceId !== deviceId) return;
      switch (event.type) {
        case "config":
          streamSizeRef.current = { width: event.width, height: event.height };
          configure(event.codec);
          return;
        case "frame":
          if (decoder?.state !== "configured") return;
          // A decoder that joins mid-stream must start at a key frame.
          if (waitingForKey && !event.key) return;
          waitingForKey = false;
          decoder.decode(
            new EncodedVideoChunk({ type: event.key ? "key" : "delta", timestamp: event.timestamp, data: event.data }),
          );
          return;
        case "still":
          if (clientStills !== undefined) return;
          setStill(`data:image/png;base64,${event.data}`);
          setFrame({ width: event.width, height: event.height });
          return;
        case "ended":
          setEnded(event.reason);
          return;
      }
    };

    const unsubscribe = mobile.onStream(onEvent);
    mobile
      .startStream(deviceId)
      .then((started) => {
        if (!disposed) setInfo(started);
      })
      .catch((cause: unknown) => {
        if (!disposed) setStartError(errorText(cause, "The live view could not start."));
      });
    return () => {
      disposed = true;
      unsubscribe();
      if (clientStills !== undefined) window.clearInterval(clientStills);
      decoder?.close();
      heldFrameRef.current?.close();
      heldFrameRef.current = undefined;
      void mobile.stopStream(deviceId).catch(() => undefined);
    };
  }, [mobile, deviceId, attempt]);

  const send = useCallback(
    (input: MobilePanelInput) => {
      mobile.input(input).then(
        () => setInputError(undefined),
        (cause: unknown) => setInputError(errorText(cause, "The device did not accept that input.")),
      );
    },
    [mobile],
  );

  const frameWidth = frame?.width;
  const frameHeight = frame?.height;
  const { platform, name } = device;
  useEffect(() => {
    if (!onAspect || !frameWidth || !frameHeight) return;
    const size = { width: frameWidth, height: frameHeight };
    const drawn = showFrame ? skinGeometry(deviceSkin({ platform, name }, size), size) : size;
    onAspect(drawn.width / drawn.height);
  }, [onAspect, frameWidth, frameHeight, showFrame, platform, name]);

  const video = info?.mode === "video" && decodeProblem === undefined;
  const modeKnown = info !== undefined && ended === undefined && startError === undefined;
  const modeReason = decodeProblem ?? info?.fallbackReason;
  useEffect(() => {
    onModeChange?.(modeKnown ? { live: video, reason: modeReason } : undefined);
  }, [onModeChange, modeKnown, video, modeReason]);
  useEffect(() => () => onModeChange?.(undefined), [onModeChange]);
  /** The backend builds a swipe from the press and release alone, so moves are not sent. */
  const pressAndReleaseOnly = info?.mode !== "video";
  // Screenshots shown in place of the video are full resolution; scrcpy measures touches in its own frame.
  const inputSize = (info?.mode === "video" ? streamSizeRef.current : undefined) ?? frame;
  const pointFor = (client: Point, rect: DOMRect): Point | undefined => {
    if (!frame || !inputSize) return undefined;
    const point = framePoint(client, rect, frame);
    if (!point || (inputSize.width === frame.width && inputSize.height === frame.height)) return point;
    return {
      x: Math.round((point.x * inputSize.width) / frame.width),
      y: Math.round((point.y * inputSize.height) / frame.height),
    };
  };
  const trailPoint = (client: Point, screenRect: DOMRect): Point | undefined => {
    const box = zoomRef.current?.getBoundingClientRect();
    if (!box) return undefined;
    // The trail stays on the screen even when the pointer leaves it mid-drag.
    const x = Math.max(screenRect.left, Math.min(screenRect.right, client.x));
    const y = Math.max(screenRect.top, Math.min(screenRect.bottom, client.y));
    return { x: x - box.left, y: y - box.top };
  };

  const onPointerDown = (event: PointerEvent<HTMLElement>) => {
    event.currentTarget.focus();
    if (event.button !== 0) return;
    if (inputBlocked) {
      onBlockedInput();
      return;
    }
    const client = { x: event.clientX, y: event.clientY };
    const rect = event.currentTarget.getBoundingClientRect();
    const point = pointFor(client, rect);
    if (!point) return;
    event.currentTarget.setPointerCapture(event.pointerId);
    pointerDownRef.current = true;
    if (!video) {
      const start = trailPoint(client, rect);
      setTrail(start ? { from: start, to: start } : undefined);
    }
    send({ deviceId, type: "touch", action: "down", ...point });
  };
  const onPointerMove = (event: PointerEvent<HTMLElement>) => {
    if (!pointerDownRef.current) return;
    const client = { x: event.clientX, y: event.clientY };
    const rect = event.currentTarget.getBoundingClientRect();
    if (!video) {
      const to = trailPoint(client, rect);
      if (to) setTrail((current) => (current ? { ...current, to } : current));
    }
    if (pressAndReleaseOnly) return;
    const point = pointFor(client, rect);
    if (point) send({ deviceId, type: "touch", action: "move", ...point });
  };
  const onPointerUp = (event: PointerEvent<HTMLElement>) => {
    if (!pointerDownRef.current) return;
    pointerDownRef.current = false;
    setTrail(undefined);
    const point = pointFor({ x: event.clientX, y: event.clientY }, event.currentTarget.getBoundingClientRect());
    if (point) send({ deviceId, type: "touch", action: "up", ...point });
  };

  const playSwipe = (steps: readonly TouchStep[], onlyPressAndRelease: boolean) => {
    const wait = (milliseconds: number) => new Promise((resolve) => window.setTimeout(resolve, milliseconds));
    swipesRef.current = swipesRef.current.then(async () => {
      for (const [index, step] of steps.entries()) {
        if (onlyPressAndRelease && step.action === "move") continue;
        if (step.action === "up") await wait(onlyPressAndRelease ? WHEEL_STILLS_HOLD_MS : WHEEL_SETTLE_MS);
        else if (index > 0) await wait(WHEEL_STEP_MS);
        if (unmountedRef.current) return;
        send({ deviceId, type: "touch", ...step });
      }
    });
  };
  /** Android takes wheel notches as they come while scrcpy carries input. Everything else gets a swipe. */
  const scrollsLive = info?.mode === "video" && device.platform === "android";
  /** Sends the first notch at once, then what gathered since, once per step. */
  const scrollLive = (notches: Point, point: Point) => {
    const waiting = scrollRef.current;
    if (waiting) {
      waiting.dx += notches.x;
      waiting.dy += notches.y;
      waiting.point = point;
      return;
    }
    const clamp = (value: number) => Math.max(-MAX_NOTCHES, Math.min(MAX_NOTCHES, value));
    const flush = (dx: number, dy: number, at: Point) => {
      send({ deviceId, type: "scroll", ...at, dx: clamp(dx), dy: clamp(dy) });
      const timer = window.setTimeout(() => {
        const gathered = scrollRef.current;
        scrollRef.current = undefined;
        if (gathered && (gathered.dx !== 0 || gathered.dy !== 0)) flush(gathered.dx, gathered.dy, gathered.point);
      }, WHEEL_STEP_MS);
      scrollRef.current = { dx: 0, dy: 0, point: at, timer };
    };
    flush(notches.x, notches.y, point);
  };
  const onWheelRef = useRef<(event: WheelEvent) => void>(() => undefined);
  onWheelRef.current = (event: WheelEvent) => {
    event.preventDefault();
    if (inputBlocked) {
      onBlockedInput();
      return;
    }
    if (pointerDownRef.current || !inputSize || !(event.currentTarget instanceof HTMLElement)) return;
    const rect = event.currentTarget.getBoundingClientRect();
    const pixels = wheelPixels(event, rect);
    if (scrollsLive) {
      const at = pointFor({ x: event.clientX, y: event.clientY }, rect);
      if (at) scrollLive({ x: pixels.x / WHEEL_NOTCH_PX, y: pixels.y / WHEEL_NOTCH_PX }, at);
      return;
    }
    const delta = { x: (pixels.x * inputSize.width) / rect.width, y: (pixels.y * inputSize.height) / rect.height };
    const burst = wheelRef.current;
    if (burst) {
      burst.delta = { x: burst.delta.x + delta.x, y: burst.delta.y + delta.y };
      return;
    }
    const point = pointFor({ x: event.clientX, y: event.clientY }, rect);
    if (!point) return;
    const onlyPressAndRelease = pressAndReleaseOnly;
    const timer = window.setTimeout(() => {
      const ended = wheelRef.current;
      wheelRef.current = undefined;
      if (ended) playSwipe(wheelSwipe(ended.delta, ended.point, ended.size), onlyPressAndRelease);
    }, WHEEL_BURST_MS);
    wheelRef.current = { delta, point, size: inputSize, timer };
  };
  // React listens to wheel passively, and only an active listener can keep the panel from scrolling.
  useEffect(() => {
    if (!screen) return;
    const listener = (event: WheelEvent) => onWheelRef.current(event);
    screen.addEventListener("wheel", listener, { passive: false });
    return () => screen.removeEventListener("wheel", listener);
  }, [screen]);
  const canvasNode = useCallback((node: HTMLCanvasElement | null) => {
    canvasRef.current = node;
    setScreen(node);
    const held = heldFrameRef.current;
    if (!node || !held) return;
    heldFrameRef.current = undefined;
    paintFrame(node, held);
  }, []);
  const pressSideButton = (button: SideButtonName) => {
    if (inputBlocked) {
      onBlockedInput();
      return;
    }
    send({ deviceId, type: "button", button });
  };
  const pasteText = (text: string) => {
    if (!text) return;
    if (inputBlocked) {
      onBlockedInput();
      return;
    }
    sendTextInput(mobile, deviceId, text).then(
      () => setInputError(undefined),
      (cause: unknown) => setInputError(errorText(cause, "The device did not accept the pasted text.")),
    );
  };
  const onPaste = (event: ClipboardEvent<HTMLElement>) => {
    event.preventDefault();
    window.clearTimeout(pasteFallbackRef.current);
    pasteFallbackRef.current = undefined;
    pasteText(event.clipboardData.getData("text/plain"));
  };
  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (isPasteShortcut(event)) {
      if (inputBlocked) {
        event.preventDefault();
        onBlockedInput();
        return;
      }
      window.clearTimeout(pasteFallbackRef.current);
      pasteFallbackRef.current = window.setTimeout(() => {
        pasteFallbackRef.current = undefined;
        if (unmountedRef.current) return;
        if (!navigator.clipboard) {
          setInputError("ZLI could not read the clipboard. Paste into Type text instead.");
          return;
        }
        navigator.clipboard
          .readText()
          .then(pasteText, () => setInputError("ZLI could not read the clipboard. Paste into Type text instead."));
      }, PASTE_FALLBACK_MS);
      return;
    }
    const input = keyInput(deviceId, event);
    if (!input) return;
    event.preventDefault();
    if (inputBlocked) {
      onBlockedInput();
      return;
    }
    send(input);
  };

  if (startError)
    return (
      <EmptyState icon="alert" tone="danger" title="The live view could not start" detail={startError}>
        <Button size="sm" icon="reload" onClick={() => setAttempt((value) => value + 1)}>
          Try again
        </Button>
      </EmptyState>
    );
  if (ended)
    return (
      <EmptyState icon="pause" title="The live view stopped" detail={ended}>
        <Button size="sm" icon="play" onClick={() => setAttempt((value) => value + 1)}>
          Show it again
        </Button>
      </EmptyState>
    );

  const framed = showFrame && frame !== undefined;
  const screenProps = {
    className: `mobile-screen${inputBlocked ? " is-blocked" : ""}`,
    tabIndex: 0,
    "aria-label": `${device.name} screen. Click to tap, drag or scroll to swipe, and type to send keys. Shift+Tab leaves the screen.`,
    onPointerDown,
    onPointerMove,
    onPointerUp,
    onPointerCancel: onPointerUp,
    onKeyDown,
    onPaste,
  };

  return (
    <div className="mobile-viewer">
      {inputError ? (
        <div className="banner banner-danger" role="alert">
          <Icon name="alert" size={14} />
          <span className="banner-message">{inputError}</span>
        </div>
      ) : null}
      <div className={`mobile-stage${zoom === "actual" ? " is-actual" : ""}`}>
        {!frame ? <LoadingState className="mobile-stage-loading" label={`Connecting to ${device.name}`} /> : null}
        <div className={`mobile-zoom${framed ? " is-framed" : ""}`} ref={zoomRef}>
          <DeviceFrame
            device={device}
            frame={frame}
            shown={showFrame}
            zoom={zoom}
            blocked={inputBlocked}
            onPress={pressSideButton}
          >
            {video ? (
              <canvas
                {...screenProps}
                ref={canvasNode}
                hidden={!frame}
                style={frame ? screenStyle(frame, zoom, framed) : undefined}
              />
            ) : still && frame ? (
              <img
                {...screenProps}
                ref={setScreen}
                src={still}
                alt={`${device.name} screen`}
                draggable={false}
                style={screenStyle(frame, zoom, framed)}
              />
            ) : null}
          </DeviceFrame>
          {trail ? (
            <svg className="mobile-trail" aria-hidden="true">
              <line
                className="mobile-trail-shade"
                x1={trail.from.x}
                y1={trail.from.y}
                x2={trail.to.x}
                y2={trail.to.y}
              />
              <line className="mobile-trail-line" x1={trail.from.x} y1={trail.from.y} x2={trail.to.x} y2={trail.to.y} />
              <circle className="mobile-trail-start" cx={trail.from.x} cy={trail.from.y} r={4} />
              <circle className="mobile-trail-end" cx={trail.to.x} cy={trail.to.y} r={9} />
            </svg>
          ) : null}
        </div>
      </div>
      {modeReason ? <p className="mobile-note">{modeReason}</p> : null}
    </div>
  );
}

/** Draws a decoded frame, sizing the canvas to it, and frees it. */
function paintFrame(canvas: HTMLCanvasElement, videoFrame: VideoFrame) {
  // Setting a canvas's size clears it, so it only happens when the size changed.
  if (canvas.width !== videoFrame.displayWidth || canvas.height !== videoFrame.displayHeight) {
    canvas.width = videoFrame.displayWidth;
    canvas.height = videoFrame.displayHeight;
  }
  canvas.getContext("2d")?.drawImage(videoFrame, 0, 0);
  videoFrame.close();
}

/**
 * 100% means one frame pixel per physical screen pixel, so a HiDPI display shows it at its true size. In a
 * device frame the body carries that size and the screen fills its opening.
 */
function screenStyle(frame: Size, zoom: Zoom, framed: boolean) {
  const aspectRatio = `${frame.width} / ${frame.height}`;
  return zoom === "actual" && !framed
    ? { aspectRatio, width: frame.width / (window.devicePixelRatio || 1) }
    : { aspectRatio };
}
