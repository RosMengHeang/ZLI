import type { FetchLike } from "../cloud/CloudProvider.js";

const API = "https://api.github.com";

export type GitHubAccess = {
  /** The repository's name as GitHub writes it. */
  repo: string;
  /** Who commits made on the machine belong to, unless git there already says. */
  name: string;
  email: string;
};

/**
 * Only fine-grained tokens can be limited to chosen repositories. A classic token opens everything its owner can
 * reach, so an agent that read it could too.
 */
export function assertLimitedToken(token: string): void {
  if (token.startsWith("github_pat_")) return;
  throw new Error(
    /^gh[a-z]_/u.test(token)
      ? "This token can open all of your repositories. Make a fine-grained token instead and pick only the ones this sandbox needs."
      : "This is not a fine-grained GitHub token. Those start with github_pat_.",
  );
}

/** Asks GitHub whether the token works and can see the repository. */
export async function checkGitHubAccess(fetch: FetchLike, token: string, repo: string): Promise<GitHubAccess> {
  assertLimitedToken(token);
  const get = async (path: string) => {
    let response: Awaited<ReturnType<FetchLike>>;
    try {
      response = await fetch(`${API}${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "User-Agent": "ZLI",
          "X-GitHub-Api-Version": "2022-11-28",
        },
        signal: AbortSignal.timeout(20_000),
      });
    } catch {
      throw new Error("Could not reach GitHub. Check your internet connection.");
    }
    if (response.status === 401) {
      throw new Error("GitHub did not accept this token. It may have expired. Make a new one and paste it here.");
    }
    return { status: response.status, body: response.ok ? (JSON.parse(await response.text()) as unknown) : undefined };
  };
  const user = await get("/user");
  if (!user.body) throw new Error(`GitHub answered with HTTP ${user.status}. Try again in a moment.`);
  const found = await get(`/repos/${repo}`);
  if (found.status === 404 || found.status === 403) {
    throw new Error(`This token cannot see ${repo}. Add the repository to the token on GitHub, then try again.`);
  }
  if (!found.body) throw new Error(`GitHub answered with HTTP ${found.status}. Try again in a moment.`);
  const { login, id, name } = user.body as { login?: string; id?: number; name?: string | null };
  const { full_name: fullName } = found.body as { full_name?: string };
  if (!login) throw new Error("GitHub returned an answer ZLI cannot read.");
  return {
    repo: fullName ?? repo,
    name: name?.trim() || login,
    email: `${id === undefined ? "" : `${id}+`}${login}@users.noreply.github.com`,
  };
}
