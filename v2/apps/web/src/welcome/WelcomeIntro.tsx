import { Fragment, useEffect, useRef } from "react";

import { Button } from "../ui/Button.js";

/**
 * The first thing a fresh install shows. The ZLI tile scales in and its Z is drawn, the greeting rises in
 * word by word, and the line under it fills as ZLI looks for agents, the GitHub CLI and past sessions.
 * The bar is real progress, not a timer. "Get started" shows once those checks are back.
 */
export function WelcomeIntro({
  progress,
  status,
  ready,
  onContinue,
}: {
  /** 0 to 1: how many of the first-run checks have answered. */
  progress: number;
  status: string;
  ready: boolean;
  onContinue(): void;
}) {
  const start = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (ready) start.current?.focus();
  }, [ready]);
  const percent = Math.round(progress * 100);
  return (
    <div className="welcome-intro">
      <IntroMark />
      <h1 className="intro-title">
        {["Welcome", "to", "ZLI"].map((word, index) => (
          <Fragment key={word}>
            {index > 0 ? " " : null}
            <span
              className={index === 2 ? "intro-word is-name" : "intro-word"}
              style={{ animationDelay: `${640 + index * 80}ms` }}
            >
              {word}
            </span>
          </Fragment>
        ))}
      </h1>
      <p className="intro-sub">One window for every coding agent you run.</p>
      <div className="intro-load">
        <div
          className="intro-bar"
          role="progressbar"
          aria-label="Setting up"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={percent}
        >
          <span className="intro-bar-fill" style={{ transform: `scaleX(${Math.max(progress, 0.04)})` }} />
        </div>
        <p className="intro-status" aria-live="polite">
          {status}
        </p>
      </div>
      <div className={ready ? "intro-cta is-ready" : "intro-cta"}>
        <Button ref={start} variant="primary" size="lg" disabled={!ready} onClick={onContinue}>
          Get started
        </Button>
        <span className="intro-hint" aria-hidden="true">
          or press Enter
        </span>
      </div>
    </div>
  );
}

/** The app icon, built from its parts so the tile can land first and the interlocking frames glide together. */
function IntroMark() {
  return (
    <svg className="intro-mark" viewBox="0 0 1024 1024" width={72} height={72} aria-hidden="true" focusable={false}>
      <defs>
        <linearGradient id="intro-mark-fill" x1="0" y1="0" x2="0.8" y2="1">
          <stop offset="0" stopColor="#27272A" />
          <stop offset="0.55" stopColor="#141416" />
          <stop offset="1" stopColor="#0B0B0D" />
        </linearGradient>
        <linearGradient id="intro-mark-rim" x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFFFFF" stopOpacity="0.16" />
          <stop offset="0.4" stopColor="#FFFFFF" stopOpacity="0.03" />
          <stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>
      <g className="intro-mark-tile">
        <rect width="1024" height="1024" rx="230" fill="url(#intro-mark-fill)" />
        <rect
          x="6"
          y="6"
          width="1012"
          height="1012"
          rx="224"
          fill="none"
          stroke="url(#intro-mark-rim)"
          strokeWidth={12}
        />
      </g>
      <g transform="translate(153.6 153.6) scale(7.168)" fill="#FFFFFF">
        <path className="intro-mark-upper" d="M 10 37 V 10 H 67 A 23 23 0 0 1 67 56 H 52.8 L 73.2 28 H 28 V 37 Z" />
        <path className="intro-mark-lower" d="M 90 63 V 90 H 33 A 23 23 0 0 1 33 44 H 47.2 L 26.8 72 H 72 V 63 Z" />
      </g>
    </svg>
  );
}
