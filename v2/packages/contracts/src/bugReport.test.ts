import { describe, expect, it } from "vitest";

import {
  buildGitHubIssueUrl,
  extractErrorDetails,
  GITHUB_ISSUES_URL,
  MAX_ISSUE_URL_LENGTH,
  sanitizeBugReportText,
} from "./bugReport.js";

describe("bugReport", () => {
  it("redacts local home usernames and common token patterns", () => {
    const raw = [
      "ENOENT: /Users/alice/Projects/app/secret.txt",
      "at C:\\Users\\bob\\AppData\\Local\\ZLI\\main.js:12:3",
      "at /home/charlie/work/repo/index.ts:4:1",
      "Authorization: Bearer abcdef1234567890_secret",
      "token=ghp_1234567890abcdef1234567890",
      "key=sk-1234567890abcdef1234567890",
    ].join("\n");

    const sanitized = sanitizeBugReportText(raw);
    expect(sanitized).not.toContain("alice");
    expect(sanitized).not.toContain("bob");
    expect(sanitized).not.toContain("charlie");
    expect(sanitized).not.toContain("abcdef1234567890_secret");
    expect(sanitized).not.toContain("ghp_1234567890abcdef1234567890");
    expect(sanitized).not.toContain("sk-1234567890abcdef1234567890");
    expect(sanitized).toContain("/Users/<user>/Projects/app/secret.txt");
    expect(sanitized).toContain("C:\\Users\\<user>\\AppData\\Local\\ZLI\\main.js:12:3");
    expect(sanitized).toContain("/home/<user>/work/repo/index.ts:4:1");
  });

  it("builds a prefilled GitHub issue URL with sanitized details", () => {
    const err = new Error("Boom at /Users/alice/ZLI/app.ts");
    err.stack = "Error: Boom at /Users/alice/ZLI/app.ts\n    at run (/Users/alice/ZLI/app.ts:10:2)";

    const url = buildGitHubIssueUrl({
      source: "Workspace",
      error: err,
      version: "0.1.26",
      platform: "darwin-arm64",
    });

    const parsed = new URL(url);
    expect(`${parsed.origin}${parsed.pathname}`).toBe(GITHUB_ISSUES_URL);
    expect(parsed.searchParams.get("labels")).toBe("bug");
    expect(parsed.searchParams.get("title")).toBe("[Bug] Workspace: Boom at /Users/<user>/ZLI/app.ts");
    const body = parsed.searchParams.get("body") ?? "";
    expect(body).toContain("0.1.26");
    expect(body).toContain("darwin-arm64");
    expect(body).toContain("### Stack trace");
    expect(body).not.toContain("alice");
  });

  it("redacts lowercase Windows profile paths and key=value secrets", () => {
    const sanitized = sanitizeBugReportText(
      [
        "at c:\\users\\dana\\app\\main.js:1:1",
        "GET https://api.example.com/v1?api_key=abcd1234efgh&x=1",
        'config password: "hunter22secret"',
        "slack xoxb-1234567890-abcdefghij",
        "aws AKIAABCDEFGHIJKLMNOP",
      ].join("\n"),
    );
    expect(sanitized).not.toContain("dana");
    expect(sanitized).not.toContain("abcd1234efgh");
    expect(sanitized).not.toContain("hunter22secret");
    expect(sanitized).not.toContain("xoxb-1234567890-abcdefghij");
    expect(sanitized).not.toContain("AKIAABCDEFGHIJKLMNOP");
    expect(sanitized).toContain("api_key=<redacted>&x=1");
  });

  it("keeps the issue URL under GitHub's length limit for long non-ASCII errors", () => {
    const err = new Error(`失败 ${"错误".repeat(400)}`);
    err.stack = `Error: 失败\n${"    at 函数 (/opt/应用/文件.ts:1:1)\n".repeat(200)}`;
    const url = buildGitHubIssueUrl({ source: "Workspace", error: err, version: "0.1.26", platform: "linux-x64" });

    expect(url.length).toBeLessThanOrEqual(MAX_ISSUE_URL_LENGTH);
    const body = new URL(url).searchParams.get("body") ?? "";
    expect(body).toContain("### Error");
    expect(body).toContain("### Steps to reproduce");
  });

  it("keeps short reports whole, stack included", () => {
    const err = new Error("short");
    err.stack = "Error: short\n    at x (/opt/app.js:1:1)";
    const body = new URL(buildGitHubIssueUrl({ source: "Main process", error: err })).searchParams.get("body") ?? "";
    expect(body).toContain("at x (/opt/app.js:1:1)");
    expect(body).not.toContain("…");
  });

  it("handles non-Error values gracefully", () => {
    expect(extractErrorDetails("plain string failure")).toEqual({ message: "plain string failure" });
    expect(extractErrorDetails(undefined)).toEqual({ message: "Unexpected error" });
  });
});
