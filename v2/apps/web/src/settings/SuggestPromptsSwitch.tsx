import { Switch } from "../ui/Switch.js";
import { useAgentSettings } from "./agentSettings.js";

/** Whether chats suggest the next message. The runtime keeps it, because Claude is asked for its guesses as it starts. */
export function SuggestPromptsSwitch() {
  const { state, save } = useAgentSettings();
  const problem = state.status === "error" ? state.message : state.status === "ready" ? state.saveError : undefined;
  return (
    <Switch
      label="Suggest your next message"
      hint={
        problem ??
        "After a reply, the empty message box shows a message you might send next. Press Tab to use it. Claude's suggestions use some of your plan, and a change applies to Claude chats started after it."
      }
      checked={state.status === "ready" && state.settings.suggestPrompts !== false}
      disabled={state.status !== "ready"}
      onChange={(checked) => {
        if (state.status === "ready") void save({ ...state.settings, suggestPrompts: checked });
      }}
    />
  );
}
