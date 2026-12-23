# Suggested Next Prompt Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:executing-plans to implement this plan task-by-task.

**Goal:** Show one suggested next message in the empty message box, accepted with Tab, Right arrow, or a click.

**Architecture:** The Claude client emits `prompt.suggested`; the reactor turns it, or another agent's first "Next
steps" item, into a `thread.suggestion.changed` event stored on the thread. The web composer renders it.

**Tech Stack:** TypeScript, zod, React, vitest.

**Spec:** `docs/superpowers/specs/2026-12-23-suggested-next-prompt-design.md`

## Global Constraints

- Never send a suggestion automatically. No em dashes in UI text. Text contrast at least 4.5:1.

## Review Focus

- A Claude guess that arrives after the next turn began: dropped (Task 1, Task 2).
- A guess with no letters or digits, such as "...": dropped (Task 2).
- Tab with text in the box, Shift+Tab, or during IME composition: normal behaviour (Task 3).
- Attached file but no text: no suggestion (Task 3).
- Setting turned off while one is showing: cleared (Task 2).

### Task 1: Claude client
- [ ] Tests in `client.test.ts`: initialize carries `promptSuggestions: true` only when asked; a
  `prompt_suggestion` after `result` emits `{ type: "prompt.suggested", providerTurnId, text }`; during a turn, or
  after a failed or stopped one, it emits nothing.
- [ ] Implement in `packages/provider-claude-code/src/{protocol,schema,client}.ts`. Option: `promptSuggestions?: boolean`.

### Task 2: Runtime
- [ ] Contracts: `ThreadProjection.suggestion?: { turnId, text }`, command `thread.suggestion`, event
  `thread.suggestion.changed` (no `suggestion` clears it), `AgentSettings.suggestPrompts?: boolean`.
- [ ] Move `followUpsIn` to a shared package so the runtime can use it.
- [ ] Tests: both reducers set and clear it, and a new message clears it; the reactor handles Claude, another
  agent, an unattended chat, the setting off, and a stale turn.
- [ ] Implement in the decider, both reducers, `ProviderReactor`, the Claude adapter, and `main.ts`.

### Task 3: Composer and setting
- [ ] Tests: Tab, Right arrow and click fill without sending; Escape dismisses; text, files and Shift+Tab leave it.
- [ ] Implement in `Composer.tsx`, `ChatView.tsx`, `chat.css`, `SettingsDialog.tsx`.

### Task 4: Check
- [ ] Run `pnpm verify`'s parts and look at the message box in a browser, in light and dark.
