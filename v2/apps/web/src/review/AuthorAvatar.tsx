import { useState } from "react";

import { Icon, type IconName } from "../ui/Icon.js";

export type AuthorAvatarStatus = "open" | "draft" | "merged" | "closed" | "failed" | "pending" | "approved";

const MONOGRAM_PALETTE = [
  { bg: "rgba(37, 99, 235, 0.14)", fg: "#1d4ed8" },
  { bg: "rgba(190, 24, 93, 0.14)", fg: "#be185d" },
  { bg: "rgba(5, 150, 105, 0.14)", fg: "#047857" },
  { bg: "rgba(217, 119, 6, 0.15)", fg: "#b45309" },
  { bg: "rgba(124, 58, 237, 0.14)", fg: "#6d28d9" },
  { bg: "rgba(2, 132, 199, 0.14)", fg: "#0369a1" },
] as const;

function hashLogin(login: string): number {
  let hash = 0;
  for (let i = 0; i < login.length; i += 1) {
    hash = (hash * 31 + login.charCodeAt(i)) >>> 0;
  }
  return hash;
}

function initials(login: string): string {
  const clean = login.replace(/\[bot\]$/iu, "").trim();
  if (!clean) return "?";
  const parts = clean.split(/[-_.\s]+/u).filter(Boolean);
  if (parts.length >= 2) return `${parts[0]?.[0] ?? ""}${parts[1]?.[0] ?? ""}`.toUpperCase();
  return clean.slice(0, 2).toUpperCase();
}

function githubAvatarUrl(login: string, size: number): string | undefined {
  const clean = login.trim();
  if (!clean || clean.includes("[bot]") || !/^[a-zA-Z0-9-]+$/u.test(clean)) return undefined;
  return `https://github.com/${encodeURIComponent(clean)}.png?size=${Math.max(48, size * 2)}`;
}

/**
 * Circular author profile avatar: GitHub profile photo when available,
 * with a deterministic tinted monogram fallback and optional status badge.
 */
export function AuthorAvatar({
  login,
  avatarUrl,
  size = 34,
  status,
}: {
  login?: string | undefined;
  avatarUrl?: string | undefined;
  size?: number | undefined;
  status?: AuthorAvatarStatus | undefined;
}) {
  const [failed, setFailed] = useState(false);
  const label = login?.trim() || "Unknown";
  const src = !failed ? avatarUrl || githubAvatarUrl(label, size) : undefined;
  const tone = MONOGRAM_PALETTE[hashLogin(label.toLowerCase()) % MONOGRAM_PALETTE.length] ?? MONOGRAM_PALETTE[0];

  const badgeIcon: IconName | undefined =
    status === "merged"
      ? "merge"
      : status === "failed"
        ? "alert"
        : status === "closed"
          ? "x"
          : status
            ? "pullRequest"
            : undefined;

  return (
    <span className="pr-avatar-wrap" style={{ width: size, height: size }} aria-hidden="true">
      <span
        className="pr-avatar-circle"
        style={{
          width: size,
          height: size,
          background: tone.bg,
          color: tone.fg,
          fontSize: Math.max(10, Math.round(size * 0.36)),
        }}
      >
        {src ? (
          <img
            src={src}
            alt=""
            width={size}
            height={size}
            loading="lazy"
            decoding="async"
            onError={() => setFailed(true)}
          />
        ) : (
          initials(label)
        )}
      </span>
      {status && badgeIcon ? (
        <span className={`pr-avatar-badge is-${status}`}>
          <Icon name={badgeIcon} size={9} />
        </span>
      ) : null}
    </span>
  );
}
