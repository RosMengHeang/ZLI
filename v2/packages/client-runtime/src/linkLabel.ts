/** A pull request or issue on GitHub, Gitea, Bitbucket or GitLab, whatever part of its page the address is for. */
const REQUEST_PATH =
  /^\/[^/]+\/(?:[^/]+\/)*?[^/]+\/(?:-\/)?(pull|pulls|pull-requests|merge_requests|issues)\/(\d+)(?:\/|$)/u;

/** What a bare address reads as: "PR #255" for a pull request, the whole address for anything else. */
export function linkLabel(url: string): string {
  const match = REQUEST_PATH.exec(/^https?:\/\/[^/?#]+([^?#]*)/iu.exec(url)?.[1] ?? "");
  if (!match) return url;
  if (match[1] === "issues") return `Issue #${match[2]}`;
  return match[1] === "merge_requests" ? `MR !${match[2]}` : `PR #${match[2]}`;
}
