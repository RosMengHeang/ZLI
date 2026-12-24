import { type ProviderModelOption, USUAL_LOGIN_ACCOUNT_ID } from "@zli-v2/contracts";
import { type KeyboardEvent, useEffect, useId, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { togglePin, updateAppSettings, useAppSettings } from "../settings/appSettings.js";
import { scrollMovesAnchor, useAnchoredPlacement } from "../ui/anchoredPopup.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { Menu, type MenuRequest } from "../ui/Menu.js";
import { DEFAULT_MODEL, modelOptions } from "../ui/ModelMark.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { type AgentChoice, choiceKey } from "./agentModels.js";
import { reasoningHint, reasoningLabel } from "./reasoning.js";

type Row = AgentChoice;

/** Sizes the menu is built from. chat.css pins the rows to these, so the sum is exact. */
const SEARCH = 36;
const HEAD = 28;
const MODEL_ROW = 32;
const AGENT_ROW = 32;
const ROW_GAP = 1;
const FAST_ROW = 37;
const MENU_PADDING = 8;
const MAX_HEIGHT = 420;
/** Fewer models than this, with no other agent to browse, need no search box. */
const SEARCH_FROM = 7;
/** How long the pointer rests on an agent before its models show, so crossing one on the way to a model does not. */
const HOVER_REST_MS = 90;

const listHeight = (rows: number, row: number) => rows * row + Math.max(0, rows - 1) * ROW_GAP;

/** Auto's place among the agents: ZLI picks the agent and model itself. */
const AUTO = "auto";

/** Auto as the first choice in the picker: ZLI picks the agent and model, at one of these levels. */
export type AutoChoice = {
  levels: readonly { value: string; label: string; description: string; icon?: IconName | undefined }[];
  /** The level picked; undefined while a set agent and model are picked instead. */
  value: string | undefined;
  onPick(level: string): void;
};

/** How hard the chat's own model thinks, picked in the menu's right column. */
export type ThinkingChoice = {
  /** "Effort" or "Reasoning", whichever the agent calls it. */
  noun: string;
  levels: readonly string[];
  /** The level a message goes with when none is picked. */
  defaultLevel: string | undefined;
  /** The level picked for the next message. Undefined uses the default. */
  value: string | undefined;
  onChange(level: string | undefined): void;
  /** Whether fast is on. Undefined when the model has no faster mode, which hides the switch. */
  fast?: boolean | undefined;
  onFastChange?: ((fast: boolean) => void) | undefined;
};

/**
 * The agents sit in a rail down the left, the browsed one's models in a searchable list beside them, and the
 * chat's thinking level on the right. Rest on or arrow along the rail to see another agent's models, or click one
 * to keep it shown; pick a model to switch. With no other agent to offer, as once a conversation has started, the
 * rail is left out.
 */
export function AgentModelPicker({
  provider,
  agentName,
  agentPlan,
  agentAccount,
  models,
  model,
  others,
  locked,
  tooltip,
  onModelChange,
  onAgentChange,
  agentSwitchBlocked,
  auto,
  thinking,
  prefer = "above",
  className,
  field = false,
  onOpen,
}: {
  provider: string | undefined;
  agentName: string;
  /** The chat's own agent's plan, shown beside its name. */
  agentPlan?: string | undefined;
  /** The chat's own login, once its agent has saved accounts. */
  agentAccount?: { id: string; label: string; tag: string } | undefined;
  models: readonly ProviderModelOption[] | undefined;
  model: string | undefined;
  /** Every agent and login to offer. The chat's own may be among them, marked `current`, and keeps that place. */
  others: readonly AgentChoice[];
  /** The agent cannot change models inside this session. */
  locked: boolean;
  tooltip: string;
  onModelChange(model: string | undefined): void;
  onAgentChange(provider: string, model: string | undefined, accountId?: string): void;
  /** Shows the other agents to browse but holds the switch, saying why. */
  agentSwitchBlocked?: string | undefined;
  /** Offers Auto before the agents, for a buddy whose model ZLI may pick. */
  auto?: AutoChoice | undefined;
  /** The thinking level, for an agent that has levels. */
  thinking?: ThinkingChoice | undefined;
  /** Which side of the trigger the menu opens on when it fits there. */
  prefer?: "above" | "below";
  className?: string | undefined;
  /** Looks like a form field, full width, instead of a toolbar button. */
  field?: boolean;
  /** Called each time the menu opens, so the agent and model lists can be read again. */
  onOpen?: (() => void) | undefined;
}) {
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const triggerRef = useRef<HTMLButtonElement>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const agentsRef = useRef<HTMLDivElement>(null);
  const modelsRef = useRef<HTMLDivElement>(null);
  const levelsRef = useRef<HTMLDivElement>(null);
  const searchRef = useRef<HTMLInputElement>(null);
  const agentsId = useId();
  const modelsId = useId();
  const placement = useAnchoredPlacement(open, triggerRef, menuRef, {
    prefer,
    align: "start",
    gap: 6,
    edge: 8,
  });
  const autoRow: Row | undefined = auto
    ? { provider: AUTO as Row["provider"], name: "Auto", models: undefined, plan: undefined }
    : undefined;
  const autoOn = auto?.value !== undefined && autoRow !== undefined;
  const own: Row =
    autoOn && autoRow
      ? autoRow
      : {
          provider: (provider ?? "") as Row["provider"],
          name: agentName,
          models,
          plan: agentPlan,
          ...(agentAccount ? { accountId: agentAccount.id, account: agentAccount.label, tag: agentAccount.tag } : {}),
        };
  const isAuto = (agent: Row) => agent.provider === (AUTO as Row["provider"]);
  /** The rows beside an agent's mark: Auto's levels, or the agent's models. */
  const optionsFor = (agent: Row, current: string | undefined) =>
    isAuto(agent)
      ? (auto?.levels ?? []).map((level) => ({
          value: level.value,
          label: level.label,
          icon: level.icon ? <Icon name={level.icon} size={13} /> : null,
          description: level.description,
        }))
      : modelOptions(agent.models, current, agent.provider || undefined);
  const ownKey = choiceKey(own);
  const [shown, setShown] = useState(ownKey);
  // A clicked agent stays shown until another is clicked or reached with the keys; hovering no longer changes it.
  const [chosen, setChosen] = useState(false);
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const stopHover = () => clearTimeout(hoverTimer.current);
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  const { pinnedAgents, pinnedModels } = useAppSettings();
  // Only agents that can run right now: one that is not installed or signed in is left out, not greyed.
  // Pinned agents come first, in the order they were pinned. The chat's own agent keeps its place in the list, so
  // switching never moves it; it leads only when the list does not hold it.
  // Of the others, only agents ZLI can confirm will run: a plan or an API key on their sign-in, models their CLI
  // listed for the account (Grok and OpenCode list them only when signed in), or a saved account of their own.
  const confirmed = (agent: AgentChoice) =>
    !agent.unavailable &&
    (agent.plan !== undefined ||
      (agent.models?.length ?? 0) > 0 ||
      (agent.accountId !== undefined && agent.accountId !== USUAL_LOGIN_ACCOUNT_ID));
  const listed = others.flatMap((agent) => (agent.current && !autoOn ? [own] : confirmed(agent) ? [agent] : []));
  const runnable = [...(autoRow && !autoOn ? [autoRow] : []), ...(listed.includes(own) ? [] : [own]), ...listed];
  const pinRank = (agent: Row) => {
    // Auto always comes first.
    if (isAuto(agent)) return -1;
    const at = pinnedAgents.indexOf(choiceKey(agent));
    return at === -1 ? Number.MAX_SAFE_INTEGER : at;
  };
  const agents = runnable
    .map((agent, index) => ({ agent, index }))
    .sort((a, b) => pinRank(a.agent) - pinRank(b.agent) || a.index - b.index)
    .map(({ agent }) => agent);
  const [pinMenu, setPinMenu] = useState<MenuRequest>();
  const toggleAgentPin = (key: string) =>
    updateAppSettings((current) => ({ ...current, pinnedAgents: togglePin(current.pinnedAgents, key) }));
  // A session that keeps its model still lets its thinking level change, so the menu opens to that column alone.
  const showModels = !locked;
  const hasRail = showModels && agents.length > 1;
  const active = agents.find((agent) => choiceKey(agent) === shown) ?? own;
  const isOwn = choiceKey(active) === ownKey;
  const modelPin = (value: string) => `${active.provider}:${value || DEFAULT_MODEL}`;
  const allChoices = optionsFor(active, isOwn ? model : undefined);
  // Pinned models first, in pin order; the rest keep the agent's own order.
  const pinnedChoices = pinnedModels.flatMap((pin) => allChoices.filter((option) => modelPin(option.value) === pin));
  const choices = [...pinnedChoices, ...allChoices.filter((option) => !pinnedChoices.includes(option))];
  const needle = query.trim().toLowerCase();
  const filtered = needle
    ? choices.filter(
        (option) => option.label.toLowerCase().includes(needle) || option.value.toLowerCase().includes(needle),
      )
    : choices;
  const agentPinned = pinnedAgents.includes(choiceKey(active));
  const ownValue = autoOn ? auto?.value : (model ?? DEFAULT_MODEL);
  const selectedValue = isOwn ? ownValue : undefined;
  const ownChoices = optionsFor(own, model);
  const modelLabel = ownChoices.find((option) => option.value === ownValue)?.label ?? model ?? "";
  // On the agent's own default the row is named for the model it runs; "Auto" means the agent did not say, so the
  // trigger shows the agent's logo alone.
  const shownModel = model || autoOn ? modelLabel : modelLabel === "Auto" ? undefined : modelLabel;

  const levels = thinking?.levels ?? [];
  const hasThinking = levels.length > 0;
  const level = thinking ? (thinking.value ?? thinking.defaultLevel) : undefined;
  const levelLabel = level ? reasoningLabel(level) : "Default";
  const hasFast = thinking?.fast !== undefined && thinking.onFastChange !== undefined;
  const opens = !locked || hasThinking;

  // Sized for the agent with the most models, so moving between agents never resizes the menu.
  const tallest = Math.max(
    ...agents.map((agent) =>
      listHeight(optionsFor(agent, choiceKey(agent) === ownKey ? model : undefined).length, MODEL_ROW),
    ),
  );
  const hasSearch = showModels && (hasRail || tallest > listHeight(SEARCH_FROM - 1, MODEL_ROW));
  const menuHeight =
    MENU_PADDING +
    2 +
    Math.max(
      showModels ? (hasSearch ? SEARCH : 0) + (hasRail ? HEAD : 0) + tallest : 0,
      hasRail ? listHeight(agents.length, AGENT_ROW) : 0,
      hasThinking ? HEAD + listHeight(levels.length, MODEL_ROW) + (hasFast ? FAST_ROW : 0) : 0,
    );

  const close = (returnFocus: boolean) => {
    stopHover();
    setOpen(false);
    if (returnFocus) triggerRef.current?.focus();
  };

  const placed = placement !== undefined;
  useLayoutEffect(() => {
    if (!placed) return;
    const selected =
      modelsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]') ??
      menuRef.current?.querySelector<HTMLElement>('[role="option"]');
    selected?.scrollIntoView?.({ block: "nearest" });
    agentsRef.current?.querySelector<HTMLElement>('[aria-selected="true"]')?.scrollIntoView?.({ block: "nearest" });
    // Typing searches straight away; with no search box, the arrows start on the chosen model.
    (searchRef.current ?? selected)?.focus({ preventScroll: true });
  }, [placed]);

  useEffect(() => {
    if (!open) return;
    // The right-click menu on a mark is a popup of its own; using it must not close this one.
    const inside = (target: EventTarget | null) =>
      target instanceof Node &&
      (menuRef.current?.contains(target) ||
        triggerRef.current?.contains(target) ||
        (target instanceof Element && target.closest(".menu") !== null));
    const onPointerDown = (event: PointerEvent) => {
      if (!inside(event.target)) close(false);
    };
    const onScroll = (event: Event) => {
      if (scrollMovesAnchor(event, triggerRef.current)) close(false);
    };
    const onLeave = () => close(false);
    document.addEventListener("pointerdown", onPointerDown, true);
    document.addEventListener("scroll", onScroll, true);
    window.addEventListener("resize", onLeave);
    window.addEventListener("blur", onLeave);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
      document.removeEventListener("scroll", onScroll, true);
      window.removeEventListener("resize", onLeave);
      window.removeEventListener("blur", onLeave);
    };
  });

  const openMenu = () => {
    setShown(ownKey);
    setChosen(false);
    setQuery("");
    setOpen(true);
  };

  const pick = (agent: Row, value: string) => {
    if (agentSwitchBlocked && choiceKey(agent) !== ownKey && !isAuto(agent)) return;
    close(true);
    if (isAuto(agent)) {
      if (value !== auto?.value) auto?.onPick(value);
      return;
    }
    const next = value || undefined;
    if (choiceKey(agent) === ownKey) {
      if (next !== model) onModelChange(next);
    } else onAgentChange(agent.provider, next, agent.accountId);
  };

  // The default level is sent as no level, so the agent keeps following its own default.
  const pickLevel = (picked: string) => {
    if (!thinking) return;
    const next = picked === thinking.defaultLevel ? undefined : picked;
    if (next !== thinking.value) thinking.onChange(next);
  };

  const focusIn = (list: HTMLElement | null, which: "selected" | "first") => {
    const target =
      (which === "selected" ? list?.querySelector<HTMLElement>('[aria-selected="true"]') : null) ??
      list?.querySelector<HTMLElement>('[role="option"]');
    target?.focus();
    target?.scrollIntoView?.({ block: "nearest" });
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape" || event.key === "Tab") {
      event.preventDefault();
      event.stopPropagation();
      close(true);
      return;
    }
    const target = event.target as HTMLElement;
    if (target === searchRef.current) {
      if (event.key === "ArrowDown") {
        event.preventDefault();
        focusIn(modelsRef.current, "first");
      } else if (event.key === "Enter") {
        // With nothing typed, Enter keeps the chosen model rather than taking the first row.
        const target = needle ? filtered[0] : filtered.find((option) => option.value === selectedValue);
        event.preventDefault();
        if (target) pick(active, target.value);
        else close(true);
      }
      return;
    }
    const list = target.closest<HTMLElement>('[role="listbox"]');
    if (!list) return;
    const items = [...list.querySelectorAll<HTMLElement>('[role="option"]')];
    const index = items.indexOf(target);
    const inModels = list === modelsRef.current;
    let next: HTMLElement | undefined;
    if (event.key === "ArrowDown") next = items[(index + 1) % items.length];
    else if (event.key === "ArrowUp" && inModels && index === 0 && searchRef.current) {
      event.preventDefault();
      searchRef.current.focus();
      return;
    } else if (event.key === "ArrowUp") next = items[(index - 1 + items.length) % items.length];
    else if (event.key === "Home") next = items[0];
    else if (event.key === "End") next = items.at(-1);
    else if (event.key === "ArrowRight" && list === agentsRef.current) {
      event.preventDefault();
      focusIn(modelsRef.current, "selected");
      return;
    } else if (event.key === "ArrowRight" && inModels && hasThinking) {
      event.preventDefault();
      focusIn(levelsRef.current, "selected");
      return;
    } else if (event.key === "ArrowLeft" && inModels && hasRail) {
      event.preventDefault();
      focusIn(agentsRef.current, "selected");
      return;
    } else if (event.key === "ArrowLeft" && list === levelsRef.current) {
      event.preventDefault();
      focusIn(modelsRef.current, "selected");
      return;
    } else if (event.key.length === 1 && /\S/u.test(event.key) && !event.ctrlKey && !event.metaKey && !event.altKey) {
      // A letter goes to the search box, which takes the key; with no box, it jumps to the next row it starts.
      if (searchRef.current) {
        event.preventDefault();
        setQuery((current) => current + event.key);
        searchRef.current.focus();
        return;
      }
      const key = event.key.toLowerCase();
      const ordered = [...items.slice(index + 1), ...items.slice(0, index + 1)];
      next = ordered.find((item) => item.dataset.label?.toLowerCase().startsWith(key));
      if (!next) return;
    } else return;
    event.preventDefault();
    next?.focus();
    next?.scrollIntoView?.({ block: "nearest" });
  };

  const hoverFocus = (event: { currentTarget: HTMLElement }) => {
    if (document.activeElement !== event.currentTarget) event.currentTarget.focus({ preventScroll: true });
  };

  return (
    <>
      <button
        ref={triggerRef}
        type="button"
        className={`${field ? "select picker-field" : "select-ghost"} picker-trigger composer-model${model || autoOn ? "" : " is-default"}${opens ? "" : " is-disabled"}${className ? ` ${className}` : ""}`}
        aria-haspopup="listbox"
        aria-expanded={open}
        aria-label={`Model: ${modelLabel}${hasThinking && thinking ? `, ${thinking.noun}: ${levelLabel}` : ""}`}
        aria-disabled={!opens || undefined}
        data-tooltip={open ? undefined : tooltip}
        onClick={() => {
          if (!opens) return;
          if (open) close(false);
          else {
            openMenu();
            onOpen?.();
          }
        }}
        onKeyDown={(event) => {
          if (!opens || open || (event.key !== "ArrowDown" && event.key !== "ArrowUp")) return;
          event.preventDefault();
          openMenu();
        }}
      >
        {/* The agent's logo and the model's name; the name is left out while the agent picks its own model. */}
        <span className="composer-model-mark" aria-hidden="true">
          {autoOn ? <Icon name="sparkle" size={14} /> : <ProviderMark provider={provider ?? ""} size={14} />}
        </span>
        {shownModel ? (
          <span className="picker-trigger-label">
            <span className="composer-model-name">{shownModel}</span>
          </span>
        ) : null}
        {hasThinking ? (
          <span className="composer-model-level" aria-hidden="true">
            {levelLabel}
          </span>
        ) : null}
        {thinking?.fast ? <Icon name="zap" size={11} className="composer-model-fast" /> : null}
        <Icon name="chevronDown" size={12} className="picker-chevron" />
      </button>
      {open
        ? createPortal(
            // biome-ignore lint/a11y/noStaticElementInteractions: arrow keys move between the lists inside it.
            <div
              ref={menuRef}
              className={`picker-menu agent-model-menu${hasRail ? " has-rail" : ""}${hasThinking ? " has-thinking" : ""}`}
              data-side={placement && "top" in placement ? "bottom" : "top"}
              style={
                placement
                  ? {
                      minWidth: 0,
                      ...placement,
                      height: Math.min(menuHeight, MAX_HEIGHT, Math.max(200, placement.maxHeight)),
                      maxHeight: Math.min(MAX_HEIGHT, Math.max(160, placement.maxHeight)),
                    }
                  : { left: 0, top: 0, visibility: "hidden" }
              }
              onKeyDown={onKeyDown}
            >
              {hasRail ? (
                <div
                  ref={agentsRef}
                  className="agent-model-agents"
                  id={agentsId}
                  role="listbox"
                  aria-label="Agent"
                  aria-orientation="vertical"
                >
                  {agents.map((agent) => {
                    const key = choiceKey(agent);
                    const tooltip = [agent.name, agent.account, agent.plan].filter(Boolean).join(" · ");
                    return (
                      <button
                        key={key}
                        type="button"
                        role="option"
                        tabIndex={-1}
                        aria-selected={key === choiceKey(active)}
                        className={`agent-model-agent${pinnedAgents.includes(key) ? " is-pinned" : ""}`}
                        data-label={agent.account ? `${agent.name} ${agent.account}` : agent.name}
                        data-agent={key}
                        data-tooltip={tooltip}
                        onPointerMove={(event) => {
                          stopHover();
                          if (chosen) return;
                          const row = event.currentTarget;
                          hoverTimer.current = setTimeout(() => row.focus({ preventScroll: true }), HOVER_REST_MS);
                        }}
                        onPointerLeave={stopHover}
                        onFocus={() => setShown(key)}
                        onClick={() => {
                          stopHover();
                          setChosen(true);
                          setShown(key);
                          focusIn(modelsRef.current, "first");
                        }}
                        onContextMenu={(event) => {
                          event.preventDefault();
                          if (isAuto(agent)) return;
                          const box = event.currentTarget.getBoundingClientRect();
                          const fromKeyboard = event.clientX === 0 && event.clientY === 0;
                          const isPinned = pinnedAgents.includes(key);
                          setPinMenu({
                            x: fromKeyboard ? box.right : event.clientX,
                            y: fromKeyboard ? box.top : event.clientY,
                            label: `${agent.name} actions`,
                            items: [
                              {
                                label: isPinned ? "Unpin" : "Pin to the front",
                                icon: "pin",
                                run: () => toggleAgentPin(key),
                              },
                            ],
                          });
                        }}
                      >
                        {pinnedAgents.includes(key) ? (
                          <span className="agent-model-pinned" aria-hidden="true">
                            <Icon name="pin" size={8} />
                          </span>
                        ) : null}
                        {isAuto(agent) ? (
                          <Icon name="sparkle" size={16} />
                        ) : (
                          <ProviderMark provider={agent.provider} size={16} />
                        )}
                        {agent.tag ? (
                          <span className="agent-model-tag" aria-hidden="true">
                            {agent.tag}
                          </span>
                        ) : null}
                        <span className="sr-only">{tooltip.replaceAll(" · ", ", ")}</span>
                      </button>
                    );
                  })}
                </div>
              ) : null}
              {showModels ? (
                <div className="agent-model-column">
                  {hasSearch ? (
                    <div className="search-list-filter agent-model-search">
                      <Icon name="search" size={13} />
                      <input
                        ref={searchRef}
                        aria-label="Search models"
                        aria-controls={modelsId}
                        placeholder="Search models"
                        value={query}
                        onChange={(event) => setQuery(event.target.value)}
                      />
                    </div>
                  ) : null}
                  {hasRail ? (
                    <div className="agent-model-head">
                      <span className="agent-model-head-name">
                        {isAuto(active)
                          ? "ZLI picks for each job"
                          : !isOwn && agentSwitchBlocked
                            ? `${active.name} · ${agentSwitchBlocked}`
                            : [active.name, active.account, active.plan].filter(Boolean).join(" · ")}
                      </span>
                      {isAuto(active) ? null : (
                        <button
                          type="button"
                          tabIndex={-1}
                          className={`agent-model-pin${agentPinned ? " is-on" : ""}`}
                          aria-pressed={agentPinned}
                          aria-label={agentPinned ? `Unpin ${active.name}` : `Pin ${active.name}`}
                          data-tooltip={agentPinned ? "Unpin agent" : "Pin agent to the front"}
                          onClick={() => toggleAgentPin(choiceKey(active))}
                        >
                          <Icon name="pin" size={12} />
                        </button>
                      )}
                    </div>
                  ) : null}
                  <div
                    ref={modelsRef}
                    className="agent-model-models picker-list"
                    id={modelsId}
                    role="listbox"
                    aria-label={`${[active.name, active.account].filter(Boolean).join(", ")} models`}
                  >
                    {filtered.length === 0 ? (
                      <p className="agent-model-empty">
                        No {active.name} model matches “{query.trim()}”.
                      </p>
                    ) : null}
                    {filtered.map((option, index) => {
                      const selected = option.value === selectedValue;
                      const pinKey = modelPin(option.value);
                      const pinned = pinnedModels.includes(pinKey);
                      const after = filtered[index + 1];
                      const lastPinned = pinned && after !== undefined && !pinnedModels.includes(modelPin(after.value));
                      const blocked = !isOwn && agentSwitchBlocked !== undefined;
                      return (
                        <button
                          key={option.value}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={selected}
                          aria-disabled={blocked || undefined}
                          className={`picker-option${pinned ? " is-pinned" : ""}${lastPinned ? " is-last-pinned" : ""}`}
                          data-label={option.label}
                          data-tooltip={
                            blocked ? agentSwitchBlocked : "description" in option ? option.description : undefined
                          }
                          onPointerMove={hoverFocus}
                          onClick={() => pick(active, option.value)}
                        >
                          {option.icon ? (
                            <span className="picker-option-icon" aria-hidden="true">
                              {option.icon}
                            </span>
                          ) : null}
                          <span className="picker-option-label">{option.label}</span>
                          {/* Not a button inside a button: a span that takes the click before the row does. */}
                          {isAuto(active) ? null : (
                            // biome-ignore lint/a11y/noStaticElementInteractions: a pointer shortcut; the row stays the option.
                            <span
                              className={`agent-model-pin is-row${pinned ? " is-on" : ""}`}
                              role="presentation"
                              data-tooltip={pinned ? "Unpin model" : "Pin model to the top"}
                              onClick={(event) => {
                                event.stopPropagation();
                                updateAppSettings((current) => ({
                                  ...current,
                                  pinnedModels: togglePin(current.pinnedModels, pinKey),
                                }));
                              }}
                            >
                              <Icon name="pin" size={12} />
                            </span>
                          )}
                          {selected ? (
                            <span className="agent-model-check" aria-hidden="true">
                              <Icon name="check" size={13} />
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                </div>
              ) : null}
              {thinking && hasThinking ? (
                <div className="agent-model-thinking">
                  <div className="agent-model-head">
                    <span className="agent-model-head-name">{thinking.noun}</span>
                    {shownModel ? <span className="agent-model-thinking-model">{shownModel}</span> : null}
                  </div>
                  <div
                    ref={levelsRef}
                    className="agent-model-levels"
                    role="listbox"
                    aria-label={shownModel ? `${thinking.noun} for ${shownModel}` : thinking.noun}
                  >
                    {levels.map((option) => {
                      const selected = option === level;
                      return (
                        <button
                          key={option}
                          type="button"
                          role="option"
                          tabIndex={-1}
                          aria-selected={selected}
                          className="picker-option"
                          data-label={reasoningLabel(option)}
                          data-tooltip={reasoningHint(option) || undefined}
                          onPointerMove={hoverFocus}
                          onClick={() => pickLevel(option)}
                        >
                          <span className="picker-option-label">{reasoningLabel(option)}</span>
                          {option === thinking.defaultLevel ? (
                            <span className="agent-model-level-default">Default</span>
                          ) : null}
                          {selected ? (
                            <span className="agent-model-check" aria-hidden="true">
                              <Icon name="check" size={13} />
                            </span>
                          ) : null}
                        </button>
                      );
                    })}
                  </div>
                  {hasFast && thinking.onFastChange ? (
                    <button
                      type="button"
                      tabIndex={-1}
                      className={`agent-model-fast${thinking.fast ? " is-on" : ""}`}
                      aria-pressed={thinking.fast}
                      data-tooltip={
                        thinking.fast
                          ? "Fast mode is on: quicker answers, billed at a higher rate"
                          : "Fast mode: quicker answers from the same model, billed at a higher rate"
                      }
                      onClick={() => thinking.onFastChange?.(!thinking.fast)}
                    >
                      <Icon name="zap" size={12} />
                      Fast
                    </button>
                  ) : null}
                </div>
              ) : null}
            </div>,
            document.body,
          )
        : null}
      {open && pinMenu ? <Menu request={pinMenu} onClose={() => setPinMenu(undefined)} /> : null}
    </>
  );
}
