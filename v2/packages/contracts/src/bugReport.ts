export const GITHUB_ISSUES_URL = "https://github.com/RosMengHeang/ZLI/issues/new";

const MAX_TITLE_LENGTH = 100;
const MAX_MESSAGE_LENGTH = 400;
const MAX_STACK_LENGTH = 1400;
/** GitHub rejects new-issue URLs past roughly 8 KB; percent-encoding can triple text, and non-ASCII more. */
export const MAX_ISSUE_URL_LENGTH = 8000;

export type BugReportInput = {
  /** Short area where the error happened, such as "Workspace", "Startup", or "Main process". */
  source: string;
  error: unknown;
  version?: string | undefined;
  platform?: string | undefined;
};

export type ExtractedError = {
  name?: string | undefined;
  message: string;
  stack?: string | undefined;
};

/** Removes local home directory usernames and common token shapes before putting text in a public URL. */
export function sanitizeBugReportText(value: string): string {
  return value
    .replace(/([A-Za-z]:\\Users\\)[^\\\r\n]+/giu, "$1<user>")
    .replace(/(\/Users\/)[^/\r\n]+/giu, "$1<user>")
    .replace(/(\/home\/)[^/\r\n]+/gu, "$1<user>")
    .replace(
      /\b(gh[pousr]_[A-Za-z0-9_]{16,}|github_pat_[A-Za-z0-9_]{16,}|sk-[A-Za-z0-9_-]{16,}|xox[abprs]-[A-Za-z0-9-]{10,}|AKIA[0-9A-Z]{16})\b/gu,
      "<redacted>",
    )
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]{12,}/giu, "$1<redacted>")
    .replace(
      /\b((?:api[_-]?key|access[_-]?token|refresh[_-]?token|client[_-]?secret|token|secret|password|passwd)\s*[=:]\s*["']?)[^\s"'&,;]{6,}/giu,
      "$1<redacted>",
    );
}

export function extractErrorDetails(error: unknown): ExtractedError {
  if (error instanceof Error) {
    const message = sanitizeBugReportText(error.message || error.name || "Unexpected error").trim();
    const stack = error.stack ? sanitizeBugReportText(error.stack).trim() : undefined;
    return {
      ...(error.name ? { name: error.name } : {}),
      message: message || "Unexpected error",
      ...(stack ? { stack } : {}),
    };
  }
  if (typeof error === "string") {
    const message = sanitizeBugReportText(error).trim();
    return { message: message || "Unexpected error" };
  }
  if (error && typeof error === "object" && "message" in error && typeof error.message === "string") {
    const name = "name" in error && typeof error.name === "string" ? error.name : undefined;
    const stack =
      "stack" in error && typeof error.stack === "string" ? sanitizeBugReportText(error.stack).trim() : undefined;
    const message = sanitizeBugReportText(error.message).trim();
    return {
      ...(name ? { name } : {}),
      message: message || "Unexpected error",
      ...(stack ? { stack } : {}),
    };
  }
  return { message: sanitizeBugReportText(String(error ?? "Unexpected error")).trim() || "Unexpected error" };
}

function truncate(value: string, max: number): string {
  if (value.length <= max) return value;
  if (max <= 1) return "…";
  let cut = value.slice(0, max - 1);
  // A cut between a surrogate pair would leave half an emoji that encodes as a replacement character.
  if (/[\uD800-\uDBFF]$/u.test(cut)) cut = cut.slice(0, -1);
  return `${cut}…`;
}

/** Builds a prefilled GitHub new-issue URL for a crash or unexpected error. */
export function buildGitHubIssueUrl(report: BugReportInput): string {
  const details = extractErrorDetails(report.error);
  const firstLine =
    details.message
      .split(/\r?\n/u)
      .find((line) => line.trim())
      ?.trim() || "Unexpected error";
  const titlePrefix = report.source ? `[Bug] ${report.source}: ` : "[Bug] ";
  const title = truncate(`${titlePrefix}${firstLine}`, MAX_TITLE_LENGTH);
  let messageLimit = MAX_MESSAGE_LENGTH;
  let stackLimit = details.stack ? MAX_STACK_LENGTH : 0;
  for (;;) {
    const url = issueUrl(report, details, title, messageLimit, stackLimit);
    if (url.length <= MAX_ISSUE_URL_LENGTH) return url;
    if (stackLimit > 0) stackLimit = stackLimit > 100 ? Math.floor(stackLimit / 2) : 0;
    else if (messageLimit > 40) messageLimit = Math.floor(messageLimit / 2);
    else return url;
  }
}

function issueUrl(
  report: BugReportInput,
  details: ExtractedError,
  title: string,
  messageLimit: number,
  stackLimit: number,
): string {
  const bodyLines = [
    "### What happened",
    `ZLI ran into an unexpected error in **${report.source || "App"}**.`,
    "",
    "### Environment",
    `- Version: \`${report.version || "unknown"}\``,
    `- Platform: \`${report.platform || "unknown"}\``,
    "",
    "### Error",
    "```text",
    truncate(details.message, messageLimit),
    "```",
  ];
  if (details.stack && stackLimit > 0) {
    bodyLines.push("", "### Stack trace", "```text", truncate(details.stack, stackLimit), "```");
  }
  bodyLines.push("", "### Steps to reproduce", "1. ");
  const params = new URLSearchParams({
    title,
    labels: "bug",
    body: bodyLines.join("\n"),
  });
  return `${GITHUB_ISSUES_URL}?${params.toString()}`;
}
