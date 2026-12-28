import { useEffect, useRef } from "react";
import { useExternalStore } from "../runtime/useExternalStore.js";
import { type ChatBackdrop as ChatBackdropSettings, useAppSettings } from "../settings/appSettings.js";
import {
  type BackdropPlace,
  drawBackdrop,
  fillsChat,
  hexToRgb,
  isAnimatedStyle,
  type Point,
  paintAsciiRipple,
  parseColor,
  type Rgb,
} from "./backdrop.js";
import { useBackdropImage } from "./backdropImage.js";
import "./backdrop.css";

const FALLBACK_ACCENT: Rgb = [74, 111, 220];
const TAU = Math.PI * 2;
/** One loop of the motion takes this long, so it stays slow enough to read beside. */
const LOOP_SECONDS = 24;
const SPEED = TAU / LOOP_SECONDS;
/** The looks drawn cell by cell redraw less often than the smooth ones. */
const FRAME_SECONDS: Record<string, number> = { dither: 1 / 18, orbit: 1 / 18, sea: 1 / 18 };
const DEFAULT_FRAME_SECONDS = 1 / 30;
const RIPPLE_FRAME_SECONDS = 1 / 24;
/** A pointer left in place this long counts as resting, so reading a chat costs nothing. */
const RIPPLE_REST_MS = 2500;

const REDUCED_MOTION = "(prefers-reduced-motion: reduce)";

function subscribeReducedMotion(listener: () => void): () => void {
  if (typeof window.matchMedia !== "function") return () => {};
  const query = window.matchMedia(REDUCED_MOTION);
  query.addEventListener("change", listener);
  return () => query.removeEventListener("change", listener);
}

/** The system asks for less motion (the desktop app also forces it under ZLI_REDUCED_MOTION). */
function useReducedMotion(): boolean {
  return useExternalStore(
    subscribeReducedMotion,
    () => typeof window.matchMedia !== "function" || window.matchMedia(REDUCED_MOTION).matches,
    () => true,
  );
}

/**
 * Draws a background on a canvas that fills its positioned parent. The color is the one picked in
 * Settings, or the theme's accent. It redraws when the parent resizes and when anything it draws changes.
 * With `working`, a drawn look moves slowly; when work stops it finishes its loop and rests on the still
 * frame. A picture in ASCII ripples around the pointer while it moves over the panel.
 */
export function BackdropCanvas({
  backdrop,
  place = "chat",
  working = false,
  frameWidth,
}: {
  backdrop: ChatBackdropSettings;
  /** The sidebar draws its own version of the look. */
  place?: BackdropPlace;
  /** The agent is busy, so the look may move. */
  working?: boolean;
  /** Draws as if the canvas were this wide, scaled down to fit, so a small preview shows the full look. */
  frameWidth?: number;
}) {
  const ref = useRef<HTMLCanvasElement>(null);
  const theme = useAppSettings().theme;
  const image = useBackdropImage();
  const reducedMotion = useReducedMotion();
  const { style, intensity, color, imageEffect } = backdrop;
  /** Repaints at a phase; set by the drawing effect, used by the motion effect. */
  const paintAt = useRef<((phase: number) => void) | undefined>(undefined);
  const phase = useRef(0);
  const moving =
    working && backdrop.animate && !reducedMotion && place === "chat" && isAnimatedStyle(style) && !frameWidth;
  const rippling =
    backdrop.animate && !reducedMotion && place === "chat" && style === "image" && imageEffect === "ascii";

  // biome-ignore lint/correctness/useExhaustiveDependencies: the theme is read from CSS, so a theme change must redraw.
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || style === "off") return;
    let frame = 0;
    let rgb: Rgb = FALLBACK_ACCENT;
    let dark = false;
    let width = 0;
    let height = 0;
    let scale = 1;
    const measure = () => {
      const ctx = canvas.getContext("2d");
      if (!ctx) return undefined;
      const rect = canvas.getBoundingClientRect();
      width = rect.width;
      height = rect.height;
      const ratio = window.devicePixelRatio || 1;
      const pixelWidth = Math.round(width * ratio);
      const pixelHeight = Math.round(height * ratio);
      // Setting the size clears the canvas and its state, so it is only set when it changed.
      if (canvas.width !== pixelWidth || canvas.height !== pixelHeight) {
        canvas.width = pixelWidth;
        canvas.height = pixelHeight;
      }
      scale = frameWidth && width > 0 ? width / frameWidth : 1;
      const computed = getComputedStyle(canvas);
      const accent = computed.getPropertyValue("--zli-accent").trim();
      dark = computed.getPropertyValue("--zli-scheme").trim() === "dark";
      rgb =
        (color ? hexToRgb(color) : undefined) ?? (accent ? parseColor(ctx, accent, FALLBACK_ACCENT) : FALLBACK_ACCENT);
      return ctx;
    };
    const draw = (ctx: CanvasRenderingContext2D, at: number) => {
      const ratio = window.devicePixelRatio || 1;
      ctx.setTransform(ratio * scale, 0, 0, ratio * scale, 0, 0);
      drawBackdrop(ctx, width / scale, height / scale, {
        style,
        color: rgb,
        intensity,
        image,
        imageEffect,
        place,
        dark,
        phase: at,
      });
    };
    let ctx: CanvasRenderingContext2D | undefined;
    const paint = () => {
      frame = 0;
      ctx = measure();
      if (ctx) draw(ctx, phase.current);
    };
    paintAt.current = (at) => {
      if (!ctx) ctx = measure();
      if (ctx) draw(ctx, at);
    };
    const schedule = () => {
      if (!frame) frame = requestAnimationFrame(paint);
    };
    schedule();
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(schedule);
    observer?.observe(canvas);
    // A "system" theme can turn dark or light without a settings change; the root's style changes with it.
    const themeWatch = typeof MutationObserver === "undefined" ? undefined : new MutationObserver(schedule);
    themeWatch?.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ["style", "class", "data-theme"],
    });
    return () => {
      observer?.disconnect();
      themeWatch?.disconnect();
      paintAt.current = undefined;
      if (frame) cancelAnimationFrame(frame);
    };
  }, [style, intensity, color, imageEffect, image, theme, place, frameWidth]);

  // The motion: runs while `moving`, then carries on to the end of the loop, slowing down, and stops on the still frame.
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas || !isAnimatedStyle(style)) return;
    if (!moving && phase.current === 0) return;
    const frameSeconds = FRAME_SECONDS[style] ?? DEFAULT_FRAME_SECONDS;
    let raf = 0;
    let last = 0;
    // Going back to the start begins from rest, so it does not jerk into reverse.
    let velocity = moving || phase.current < Math.PI ? 0 : SPEED;
    let shown = true;
    // When work stops, the way back to the still frame takes a few seconds at most.
    let settleSpeed = SPEED;
    const tick = (now: number) => {
      raf = 0;
      if (document.hidden || !shown) {
        last = 0;
        return;
      }
      if (last && now - last < frameSeconds * 1000 - 2) {
        raf = requestAnimationFrame(tick);
        return;
      }
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      if (moving) {
        velocity += (SPEED - velocity) * Math.min(1, dt * 1.2);
        phase.current = (phase.current + velocity * dt) % TAU;
      } else {
        // Past the middle of the loop it runs on to the end; before it, it eases back to the start.
        const forward = phase.current >= Math.PI;
        const remaining = forward ? TAU - phase.current : phase.current;
        const target = Math.min(settleSpeed, remaining * 1.1 + 0.02);
        velocity += (target - velocity) * Math.min(1, dt * 3);
        const step = Math.min(remaining, Math.max(0.01, velocity) * dt);
        phase.current += forward ? step : -step;
        if (remaining - step < 0.002) phase.current = 0;
      }
      paintAt.current?.(phase.current);
      if (moving || phase.current !== 0) raf = requestAnimationFrame(tick);
    };
    const start = () => {
      if (!raf && (moving || phase.current !== 0)) raf = requestAnimationFrame(tick);
    };
    if (!moving) settleSpeed = Math.max(SPEED, Math.min(phase.current, TAU - phase.current) / 6);
    start();
    const onVisibility = () => {
      if (!document.hidden) start();
    };
    document.addEventListener("visibilitychange", onVisibility);
    const seen =
      typeof IntersectionObserver === "undefined"
        ? undefined
        : new IntersectionObserver((entries) => {
            shown = entries.some((entry) => entry.isIntersecting);
            if (shown) start();
          });
    seen?.observe(canvas);
    return () => {
      document.removeEventListener("visibilitychange", onVisibility);
      seen?.disconnect();
      if (raf) cancelAnimationFrame(raf);
    };
  }, [moving, style]);

  // The ripple: follows the pointer over the panel, and stops drawing once the pointer rests or leaves.
  useEffect(() => {
    const canvas = ref.current;
    // The layer itself lets the pointer through to the chat, so the panel around it is what is hovered.
    const panel = canvas?.closest(".chat-backdrop")?.parentElement ?? canvas?.parentElement;
    if (!rippling || !canvas || !panel) return;
    let raf = 0;
    let last = 0;
    let time = 0;
    let strength = 0;
    let over = false;
    let movedAt = 0;
    let clientX = Number.NaN;
    let clientY = Number.NaN;
    let spot: Point | undefined;
    const tick = (now: number) => {
      raf = 0;
      if (last && now - last < RIPPLE_FRAME_SECONDS * 1000 - 2) {
        raf = requestAnimationFrame(tick);
        return;
      }
      const dt = last ? Math.min(0.1, (now - last) / 1000) : 0;
      last = now;
      time += dt;
      const active = over && now - movedAt < RIPPLE_REST_MS;
      strength += ((active ? 1 : 0) - strength) * Math.min(1, dt * (active ? 8 : 4));
      if (!active && strength < 0.02) strength = 0;
      const box = canvas.getBoundingClientRect();
      const scale = frameWidth && box.width > 0 ? box.width / frameWidth : 1;
      const x = (clientX - box.left) / scale;
      const y = (clientY - box.top) / scale;
      const previous = spot;
      // It trails the pointer a little, so a quick move reads as a sweep and not a jump.
      const follow = Math.min(1, dt * 14);
      spot = previous
        ? { x: previous.x + (x - previous.x) * follow, y: previous.y + (y - previous.y) * follow }
        : { x, y };
      const ctx = canvas.getContext("2d");
      if (ctx) paintAsciiRipple(ctx, { ...spot, time, strength }, previous);
      if (active || strength > 0) {
        raf = requestAnimationFrame(tick);
        return;
      }
      spot = undefined;
      last = 0;
    };
    const onMove = (event: PointerEvent) => {
      // Chat text streaming under a still pointer also sends moves, from the same place.
      if (event.pointerType === "touch" || (event.clientX === clientX && event.clientY === clientY)) return;
      over = true;
      movedAt = event.timeStamp;
      clientX = event.clientX;
      clientY = event.clientY;
      if (!raf) raf = requestAnimationFrame(tick);
    };
    const onLeave = () => {
      over = false;
    };
    panel.addEventListener("pointermove", onMove, { passive: true });
    panel.addEventListener("pointerleave", onLeave);
    return () => {
      panel.removeEventListener("pointermove", onMove);
      panel.removeEventListener("pointerleave", onLeave);
      if (raf) cancelAnimationFrame(raf);
      // Switched off mid-ripple: put the characters back.
      const ctx = canvas.getContext("2d");
      if (ctx && spot) paintAsciiRipple(ctx, { ...spot, time, strength: 0 });
    };
  }, [rippling, frameWidth]);

  if (style === "off") return null;
  return <canvas ref={ref} className="backdrop-canvas" />;
}

/** The chat's background layer: the drawing, then soft washes of the surface where text sits. */
export function ChatBackdrop({ place = "chat", working = false }: { place?: BackdropPlace; working?: boolean } = {}) {
  const { chatBackdrop } = useAppSettings();
  if (chatBackdrop.style === "off") return null;
  if (place === "sidebar" && fillsChat(chatBackdrop.style)) return null;
  return (
    <div
      className="chat-backdrop"
      data-style={chatBackdrop.style}
      data-effect={chatBackdrop.style === "image" ? chatBackdrop.imageEffect : undefined}
      aria-hidden="true"
    >
      <BackdropCanvas backdrop={chatBackdrop} place={place} working={working} />
      <div className="chat-backdrop-veil" />
    </div>
  );
}
