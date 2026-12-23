/**
 * Strips cloud API keys, OAuth tokens, SSH tokens, and URL query tokens from error text so secrets never land in
 * logs, IPC responses, or rendered alerts.
 */
export function redactCloudSecrets(text: string): string {
  return text
    .replace(/\b(?:ibk|iboa|ibssh|boat|box|dtn|e2b|sk|dop|ss|bl)_[A-Za-z0-9._-]{4,}\b/gu, "[redacted]")
    .replace(/\bexe[01]\.[A-Za-z0-9._-]{4,}/gu, "[redacted]")
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s,;]+/giu, "$1[redacted]")
    .replace(/(X-[A-Za-z0-9-]*(?:Key|Token)\s*:\s*)[^\s,;]+/giu, "$1[redacted]")
    .replace(/([?&](?:_token|token|api_key|key)=)[^&\s]+/giu, "$1[redacted]");
}

/** Non-secret display prefix for a saved key, such as `ibk_ab...`, never revealing the secret body. */
export function safeKeyHint(apiKey: string): string {
  const trimmed = apiKey.trim();
  const underscore = trimmed.indexOf("_");
  if (underscore > 0 && underscore <= 8) {
    const prefix = trimmed.slice(0, underscore + 1);
    return `${prefix}••••`;
  }
  return "••••";
}
