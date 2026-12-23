# Suggested next prompt

Approved in chat on 2026-12-23.

**Why:** T3 Code shows a guess at the person's next message in the empty message box. ZLI should offer the same,
so a common follow-up takes one key.

**Goal:** after a turn ends, the empty message box shows one suggested message as its placeholder. Tab, Right
arrow, or a click on the "Tab" hint puts it in the box. It is never sent on its own. Escape dismisses it. Typing
replaces it.

**Not included:** guesses made by a model for Codex, fixed starter prompts, the phone app's message box.

## Where suggestions come from

- **Claude Code** makes its own. ZLI asks for them in the `initialize` request (`promptSuggestions: true`), and
  Claude sends a `prompt_suggestion` message after `result`. An older CLI ignores the field; a launch flag could
  stop it from starting. Claude skips guesses near the plan limit, and ZLI leaves that alone.
- **Other agents:** the first item under the reply's "Next steps" heading, with no model call. Claude does not use
  this, so its suggestion never changes under the person's hands.

## When none shows

The agent works or waits, Claude has background work running, the box holds anything (text, files, chips), a menu is open, the chat is unattended, or
the turn failed or was stopped. A new message clears the old suggestion.

## Setting

"Suggest your next message", under Settings > General > Chats, on by default. The runtime keeps it
(`AgentSettings.suggestPrompts`, missing means on). Turning it off clears current suggestions. Claude reads it when
a chat's process starts.

## Approaches

1. **Claude's guesses plus "Next steps" (picked).** Useful for every agent, and only Claude's cost tokens.
2. The same plus Codex `thread/sample`. Needs a newer Codex, and T3 users reported costly rereads of long chats.
3. Fixed starter prompts. Generic, and no help once work has begun.

## Builder's call

The runtime sends `thread.suggestion.changed` and keeps the text on the thread, so every window shows the same one
and it survives a reload.
