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

type GitHubUser = { login: string } & Pick<GitHubAccess, "name" | "email">;

/** Asks GitHub whether the token works, and whose it is. */
export async function gitHubUser(fetch: FetchLike, token: string): Promise<GitHubUser> {
  assertLimitedToken(token);
  const user = await reader(fetch, token)("/user");
  if (!user.body) throw new Error(`GitHub answered with HTTP ${user.status}. Try again in a moment.`);
  const { login, id, name } = user.body as { login?: string; id?: number; name?: string | null };
  if (!login) throw new Error("GitHub returned an answer ZLI cannot read.");
  return {
    login,
    name: name?.trim() || login,
    email: `${id === undefined ? "" : `${id}+`}${login}@users.noreply.github.com`,
  };
}

/** Asks GitHub whether the token works and can see the repository. */
export async function checkGitHubAccess(fetch: FetchLike, token: string, repo: string): Promise<GitHubAccess> {
  const { name, email } = await gitHubUser(fetch, token);
  const found = await reader(fetch, token)(`/repos/${repo}`);
  if (found.status === 404 || found.status === 403) {
    throw new Error(`This token cannot see ${repo}. Add the repository to the token on GitHub, then try again.`);
  }
  if (!found.body) throw new Error(`GitHub answered with HTTP ${found.status}. Try again in a moment.`);
  const { full_name: fullName } = found.body as { full_name?: string };
  return { repo: fullName ?? repo, name, email };
}

function reader(fetch: FetchLike, token: string) {
  return async (path: string) => {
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
}
