// @vitest-environment jsdom

import type { RuntimeProjection } from "@zli-v2/contracts";
import { act } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { groupPullRequests, type PullRequestRow, PullRequestsPage } from "./PullRequestsPage.js";
import { resetPullRequestStoreForTests } from "./pullRequestStore.js";
import { buttonByLabel, cleanupRuntimeRenders, renderWithRuntime, worktree } from "./testRuntime.js";

afterEach(async () => {
  await cleanupRuntimeRenders();
  resetPullRequestStoreForTests();
  // The sort the first test reverses is saved; each test starts from the default.
  window.localStorage.clear();
});

const merged = { ...worktree, worktreeId: "00000000-0000-4000-8000-000000000102", branch: "fix/ocr" };
const draft = { ...worktree, worktreeId: "00000000-0000-4000-8000-000000000103", branch: "feat/export" };
const projection = {
  projects: [{ projectId: worktree.projectId, name: "taxzy", path: "C:/app" }],
  worktrees: [worktree, merged, draft],
  threads: [],
  terminals: [],
} as unknown as RuntimeProjection;

const status = (pullRequest?: Record<string, unknown>) => ({
  branch: "feature",
  uncommittedFiles: 0,
  defaults: { title: "", body: "", base: "main" },
  ...(pullRequest ? { pullRequest } : {}),
});

const pullRequests: Record<string, Record<string, unknown>> = {
  [worktree.worktreeId]: {
    number: 12,
    url: "https://github.com/acme/app/pull/12",
    state: "OPEN",
    isDraft: false,
    title: "Split invoice export by tax year",
    updatedAt: "2026-11-18T10:00:00Z",
    checks: [{ name: "verify", state: "failed" }],
  },
  [draft.worktreeId]: {
    number: 14,
    url: "https://github.com/acme/app/pull/14",
    state: "OPEN",
    isDraft: true,
    title: "Export to PDF",
    updatedAt: "2026-11-18T11:00:00Z",
  },
  [merged.worktreeId]: {
    number: 9,
    url: "https://github.com/acme/app/pull/9",
    state: "MERGED",
    isDraft: false,
    title: "Receipt OCR totals",
    updatedAt: "2026-11-17T09:00:00Z",
  },
};

describe("PullRequestsPage", () => {
  it("lists open pull requests first, newest on top, and opens the chosen one on the right", async () => {
    const onSelect = vi.fn();
    await renderWithRuntime(
      <PullRequestsPage
        projection={projection}
        selectedId={undefined}
        onSelect={onSelect}
        onOpenChanges={() => undefined}
        onShowAgent={() => undefined}
      />,
      (command) =>
        command.type === "review.pr.status"
          ? { result: status(pullRequests[command.worktreeId as string]) }
          : command.type === "review.pr.list"
            ? { result: { pullRequests: [] } }
            : { result: { threads: [], reviews: [] } },
    );
    const filterButton = (label: string) =>
      [...document.querySelectorAll<HTMLButtonElement>(".pr-filter > button")].find((button) =>
        button.textContent?.startsWith(label),
      );
    // The page opens on the open ones; All shows the merged one too.
    await vi.waitFor(() => expect(document.querySelectorAll(".pr-list-row")).toHaveLength(2));
    await act(async () => filterButton("All")?.click());
    await vi.waitFor(() => expect(document.querySelectorAll(".pr-list-row")).toHaveLength(3));
    const names = () => [...document.querySelectorAll(".pr-list-name")].map((name) => name.textContent);
    expect(
      [...document.querySelectorAll(".pr-list-section")].map((section) => section.getAttribute("aria-label")),
    ).toEqual(["Open", "Merged and closed"]);
    expect(names()).toEqual(["Export to PDF", "Split invoice export by tax year", "Receipt OCR totals"]);
    // With nothing picked, the newest open one is the one on the right.
    expect(document.querySelector(".pr-list-row.is-active .pr-list-name")?.textContent).toBe("Export to PDF");

    // The direction button reverses the order inside each section.
    await act(async () => buttonByLabel("Newest first. Reverse the order")?.click());
    expect(names()).toEqual(["Split invoice export by tax year", "Export to PDF", "Receipt OCR totals"]);
    expect(buttonByLabel("Oldest first. Reverse the order")).toBeDefined();

    await act(async () => document.querySelectorAll<HTMLButtonElement>(".pr-list-row")[2]?.click());
    expect(onSelect).toHaveBeenCalledWith(merged.worktreeId);

    // The filter tabs narrow the list to one state; a state with none says so.
    await act(async () => filterButton("Merged")?.click());
    expect(names()).toEqual(["Receipt OCR totals"]);
    await act(async () => filterButton("Closed")?.click());
    await vi.waitFor(() =>
      expect(document.querySelector(".pr-list-empty")?.textContent).toBe("No closed pull requests."),
    );
    await act(async () => filterButton("All")?.click());
    expect(document.querySelectorAll(".pr-list-row")).toHaveLength(3);
  });

  it("says where pull requests come from when there are none", async () => {
    await renderWithRuntime(
      <PullRequestsPage
        projection={projection}
        selectedId={undefined}
        onSelect={() => undefined}
        onOpenChanges={() => undefined}
        onShowAgent={() => undefined}
      />,
      (command) =>
        command.type === "review.pr.status"
          ? { result: status() }
          : command.type === "review.pr.list"
            ? { result: { pullRequests: [] } }
            : { result: {} },
    );
    await vi.waitFor(() =>
      expect(document.querySelector(".pr-list-empty")?.textContent).toBe("No open pull requests."),
    );
    expect(document.querySelector(".pr-sort")).toBeNull();
    expect(document.querySelector(".pr-page-empty")).not.toBeNull();
  });

  it("lists the repository's other pull requests and works on one in a new worktree", async () => {
    const onWorkOn = vi.fn(async () => undefined);
    const onSelect = vi.fn();
    const listed = [
      // The worktree's own pull request comes back from the list too; it shows once, as the live row.
      { ...pullRequests[worktree.worktreeId], url: "https://github.com/acme/app/pull/12/" },
      {
        number: 21,
        url: "https://github.com/acme/app/pull/21",
        state: "OPEN",
        isDraft: false,
        title: "Fix rounding on VAT totals",
        body: "Rounds each line before summing.",
        author: { login: "sokha" },
        headRefName: "fix/vat-rounding",
        baseRefName: "main",
        fromFork: true,
        updatedAt: "2026-11-19T08:00:00Z",
      },
    ];
    const commands = await renderWithRuntime(
      <PullRequestsPage
        projection={projection}
        selectedId="https://github.com/acme/app/pull/21"
        onSelect={onSelect}
        onOpenChanges={() => undefined}
        onShowAgent={() => undefined}
        onWorkOn={onWorkOn}
      />,
      (command) =>
        command.type === "review.pr.status"
          ? { result: status(pullRequests[command.worktreeId as string]) }
          : command.type === "review.pr.list"
            ? { result: { pullRequests: command.query ? [] : listed } }
            : { result: { threads: [], reviews: [] } },
    );
    const names = () => [...document.querySelectorAll(".pr-list-name")].map((name) => name.textContent);
    await vi.waitFor(() =>
      expect(names()).toEqual(["Fix rounding on VAT totals", "Export to PDF", "Split invoice export by tax year"]),
    );
    // The list is read for the project, open ones first.
    expect(commands.find((command) => command.type === "review.pr.list")).toMatchObject({
      projectId: worktree.projectId,
      state: "open",
    });
    expect(document.querySelectorAll(".pr-list-local")).toHaveLength(2);

    // A listed one opens on the right with its description and the one action that checks it out.
    expect(document.querySelector(".pr-pane-title")?.textContent).toBe("Fix rounding on VAT totals");
    expect(document.querySelector(".pr-pane-description")?.textContent).toContain("Rounds each line");
    expect(document.querySelector(".pr-pane-fork")?.textContent).toBe("From a fork");
    const workOn = [...document.querySelectorAll<HTMLButtonElement>(".pr-pane-actions button")].find(
      (button) => button.textContent === "Work on it",
    );
    expect(workOn?.title).toBe("Checks out pr-21 in a new worktree and opens a chat there");
    await act(async () => workOn?.click());
    expect(onWorkOn).toHaveBeenCalledWith(worktree.projectId, expect.objectContaining({ number: 21 }));

    // Clicking a listed row selects it by its link.
    await act(async () => document.querySelector<HTMLButtonElement>(".pr-list-row")?.click());
    expect(onSelect).toHaveBeenCalledWith("https://github.com/acme/app/pull/21");

    // The search narrows the rows at once and asks the forge once typing stops.
    const search = document.querySelector<HTMLInputElement>(".pr-search input");
    await act(async () => {
      if (!search) return;
      Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")?.set?.call(search, "pdf");
      search.dispatchEvent(new Event("input", { bubbles: true }));
    });
    expect(names()).toEqual(["Export to PDF"]);
    await vi.waitFor(() =>
      expect(commands.some((command) => command.type === "review.pr.list" && command.query === "pdf")).toBe(true),
    );
  });

  it("says why a project's pull requests could not be read", async () => {
    await renderWithRuntime(
      <PullRequestsPage
        projection={projection}
        selectedId={undefined}
        onSelect={() => undefined}
        onOpenChanges={() => undefined}
        onShowAgent={() => undefined}
      />,
      (command) =>
        command.type === "review.pr.status"
          ? { result: status() }
          : command.type === "review.pr.list"
            ? {
                result: {
                  pullRequests: [],
                  problem: { code: "gh_unauthenticated", message: "GitHub CLI is not signed in." },
                },
              }
            : { result: {} },
    );
    await vi.waitFor(() =>
      expect(document.querySelector(".pr-list-problem")?.textContent).toBe("GitHub CLI is not signed in."),
    );
    // With the only project unreadable, the list does not also claim it is empty.
    expect(document.querySelector(".pr-list-empty")).toBeNull();
  });

  it("sorts by time, status, project, and number, either way", () => {
    const row = (id: string, project: string, pullRequest: Record<string, unknown>) =>
      ({ worktree: { ...worktree, worktreeId: id }, project, pullRequest }) as unknown as PullRequestRow;
    const rows = [
      row("a", "taxzy", pullRequests[worktree.worktreeId] as Record<string, unknown>),
      row("b", "billing", pullRequests[draft.worktreeId] as Record<string, unknown>),
      row("c", "taxzy", pullRequests[merged.worktreeId] as Record<string, unknown>),
    ];
    const shape = (...args: Parameters<typeof groupPullRequests> extends [unknown, ...infer Rest] ? Rest : never) =>
      groupPullRequests(rows, ...args).map((group) => [
        group.label,
        group.rows.map((entry) => entry.pullRequest.number),
      ]);
    expect(shape("updated")).toEqual([
      ["Open", [14, 12]],
      ["Merged and closed", [9]],
    ]);
    expect(shape("updated", "asc")).toEqual([
      ["Open", [12, 14]],
      ["Merged and closed", [9]],
    ]);
    expect(shape("status")).toEqual([
      ["Checks failed", [12]],
      ["Drafts", [14]],
      ["Merged and closed", [9]],
    ]);
    expect(shape("project")).toEqual([
      ["billing", [14]],
      ["taxzy", [12, 9]],
    ]);
    expect(shape("number", "asc")).toEqual([
      ["Open", [12, 14]],
      ["Merged and closed", [9]],
    ]);
  });
});
