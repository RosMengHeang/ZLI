import { useId } from "react";

/** The ZLI app icon (the white interlocking Z mark on an obsidian tile). Matches branding/zli-icon-square.svg. */
export function ZliLogo({ size = 20, className }: { size?: number; className?: string }) {
  const base = `zli-logo-${useId().replace(/:/gu, "")}`;
  const bgId = `${base}-bg`;
  const rimId = `${base}-rim`;
  return (
    <svg aria-hidden="true" focusable={false} width={size} height={size} viewBox="0 0 1024 1024" className={className}>
      <defs>
        <linearGradient id={bgId} x1="0" y1="0" x2="0.8" y2="1">
          <stop offset="0" stopColor="#27272A" />
          <stop offset="0.55" stopColor="#141416" />
          <stop offset="1" stopColor="#0B0B0D" />
        </linearGradient>
        <linearGradient id={rimId} x1="0" y1="0" x2="0" y2="1">
          <stop offset="0" stopColor="#FFFFFF" stopOpacity="0.16" />
          <stop offset="0.4" stopColor="#FFFFFF" stopOpacity="0.03" />
          <stop offset="1" stopColor="#FFFFFF" stopOpacity="0" />
        </linearGradient>
      </defs>
      <rect width="1024" height="1024" rx="230" fill={`url(#${bgId})`} />
      <rect x="6" y="6" width="1012" height="1012" rx="224" fill="none" stroke={`url(#${rimId})`} strokeWidth={12} />
      <g transform="translate(153.6 153.6) scale(7.168)" fill="#FFFFFF">
        <path d="M 10 37 V 10 H 67 A 23 23 0 0 1 67 56 H 52.8 L 73.2 28 H 28 V 37 Z" />
        <path d="M 90 63 V 90 H 33 A 23 23 0 0 1 33 44 H 47.2 L 26.8 72 H 72 V 63 Z" />
      </g>
    </svg>
  );
}
