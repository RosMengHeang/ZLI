import type {
  ForgeInfo,
  PullRequestInfo,
  PullRequestListState,
  PullRequestProblem,
  RuntimeProjection,
} from "@zli-v2/contracts";
import { useCallback, useEffect, useRef, useState } from "react";

import { type Dispatch, listPullRequests } from "./pullRequestClient.js";

/** How often an open Pull requests page reads the lists again. */
const REFRESH_MS = 60_000;
/** Typing in the search waits this long before asking the forge. */
const QUERY_DELAY_MS = 350;

/** A project whose repository the page lists. */
export type ListSource = { projectId: string; projectName: string };

export type ProjectPullRequests = {
  projectId: string;
  projectName: string;
  /** True while a read is under way; the last list stays on screen meanwhile. */
  loading: boolean;
  pullRequests: PullRequestInfo[];
  forge?: ForgeInfo | undefined;
  /** The CLI is missing, signed out, or the remote is on no forge ZLI knows. */
  problem?: PullRequestProblem | undefined;
  /** The read itself failed, for example because the runtime went away. */
  error?: string | undefined;
};

/** Every project that is a Git repository; the list runs in the project's own folder, open in ZLI or not. */
export function listSources(projection: Pick<RuntimeProjection, "projects">): ListSource[] {
  return projection.projects
    .filter((project) => project.git !== false)
    .map((project) => ({ projectId: project.projectId, projectName: project.name }));
}

/** Same pull request whatever case or trailing slash the link came with. */
export function pullRequestKey(url: string): string {
  return url.trim().replace(/\/+$/u, "").toLowerCase();
}

/**
 * Every pull request in each source's repository, for `state` and `query`, read again every minute while the
 * page is open. A change of state reads at once; a change of query waits until typing stops.
 */
export function useRepositoryPullRequests(
  dispatch: Dispatch,
  sources: readonly ListSource[],
  state: PullRequestListState,
  query: string,
): { lists: ProjectPullRequests[]; refresh(): void } {
  const [lists, setLists] = useState<Map<string, ProjectPullRequests>>(() => new Map());
  const [debounced, setDebounced] = useState(query.trim());
  const [tick, setTick] = useState(0);
  // Sources are rebuilt on every render; the key keeps the effect from running unless they really change.
  const sourceKey = sources.map((source) => source.projectId).join("|");
  const sourcesRef = useRef(sources);
  sourcesRef.current = sources;

  useEffect(() => {
    const trimmed = query.trim();
    if (trimmed === debounced) return;
    const timer = window.setTimeout(() => setDebounced(trimmed), QUERY_DELAY_MS);
    return () => window.clearTimeout(timer);
  }, [query, debounced]);

  useEffect(() => {
    const timer = window.setInterval(() => setTick((value) => value + 1), REFRESH_MS);
    return () => window.clearInterval(timer);
  }, []);

  // biome-ignore lint/correctness/useExhaustiveDependencies: sourceKey stands for sources, and tick asks again.
  useEffect(() => {
    let live = true;
    const current = sourcesRef.current;
    setLists((previous) => {
      const next = new Map<string, ProjectPullRequests>();
      for (const source of current) {
        const before = previous.get(source.projectId);
        next.set(source.projectId, {
          projectId: source.projectId,
          projectName: source.projectName,
          pullRequests: before?.pullRequests ?? [],
          forge: before?.forge,
          problem: before?.problem,
          loading: true,
        });
      }
      return next;
    });
    for (const source of current) {
      void listPullRequests(dispatch, source.projectId, state, debounced || undefined).then(
        (result) => {
          if (!live) return;
          setLists((previous) =>
            new Map(previous).set(source.projectId, {
              projectId: source.projectId,
              projectName: source.projectName,
              loading: false,
              pullRequests: result.pullRequests,
              forge: result.forge,
              problem: result.problem,
            }),
          );
        },
        (cause: unknown) => {
          if (!live) return;
          setLists((previous) =>
            new Map(previous).set(source.projectId, {
              projectId: source.projectId,
              projectName: source.projectName,
              loading: false,
              pullRequests: previous.get(source.projectId)?.pullRequests ?? [],
              error: cause instanceof Error ? cause.message : "The pull requests could not be read.",
            }),
          );
        },
      );
    }
    return () => {
      live = false;
    };
  }, [dispatch, sourceKey, state, debounced, tick]);

  const refresh = useCallback(() => setTick((value) => value + 1), []);
  return { lists: [...lists.values()], refresh };
}
