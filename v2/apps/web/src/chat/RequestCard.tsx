import {
  describeApproval,
  describeQuestions,
  type InputQuestion,
  type RequestChoice,
  type RequestField,
} from "@zli-v2/client-runtime";
import { isSecretCard, type ThreadRequestProjection } from "@zli-v2/contracts";
import { type KeyboardEvent, type MouseEvent, useEffect, useId, useMemo, useRef, useState } from "react";

import { Button, cx } from "../ui/Button.js";
import { Icon } from "../ui/Icon.js";
import { MenuButton, type MenuEntry } from "../ui/Menu.js";
import { DockShape, DockTabs, dockPanelProps, MAX_DOCK_TABS } from "../ui/StepDock.js";
import { insertAtCaret, usePastedSecrets } from "./PastedSecrets.js";
import { type AskingChat, type RequestAsker, RequestBody, RequestHead, type RequestPosition } from "./RequestFrame.js";
import { SecretCard } from "./SecretCard.js";

import "./requestCard.css";

/** One open request and how to answer it, for whichever agent in the chat asked. */
export type PendingRequest = {
  request: ThreadRequestProjection;
  provider: string;
  displayName: string;
  /** Where a key pasted into an answer can be saved. */
  projectId?: string | undefined;
  /** The buddy that asks. The card shows its name and face; without one it shows the provider's mark. */
  buddy?: RequestAsker["buddy"];
  /** The chat that asks, when the card shows outside of it, and what the Primary would answer. */
  chat?: AskingChat | undefined;
  /** Resolve with false when the answer did not land, or throw, and the card says so and offers the choices again. */
  onRespond(decision: unknown): Promise<unknown>;
  onAnswer(answers: Record<string, string>): Promise<unknown>;
  /** Lets this agent act without asking from now on. The card offers it only when this is given. */
  onFullAccess?: (() => Promise<unknown>) | undefined;
};

/** Request ids are each agent's own, so the thread is part of what tells two requests apart. */
const requestKey = ({ threadId, requestId }: ThreadRequestProjection) => `${threadId}:${requestId}`;

/**
 * Every open request in the chat, the host's and its guests', in one card. With more than one it pages
 * through them, so two cards never stack above the message box.
 */
export function RequestPager({ requests }: { requests: readonly PendingRequest[] }) {
  const [chosen, setChosen] = useState<string>();
  const cards = useRef(new Map<string, HTMLDivElement>());
  const paged = useRef<"previous" | "next">(undefined);
  // Follows the request by id, so answering one never jumps the card to another agent's mid-read.
  const found = requests.findIndex((entry) => requestKey(entry.request) === chosen);
  const index = found >= 0 ? found : 0;
  // The pressed arrow hides with its card, so focus moves to the same arrow on the card that took its place.
  useEffect(() => {
    const arrow = paged.current;
    paged.current = undefined;
    if (arrow && chosen)
      cards.current.get(chosen)?.querySelector<HTMLElement>(`[data-page="${arrow}"]`)?.focus({ preventScroll: true });
  }, [chosen]);
  if (requests.length === 0) return null;
  const go = (step: number) => {
    const next = requests[(index + step + requests.length) % requests.length];
    if (!next) return;
    paged.current = step < 0 ? "previous" : "next";
    setChosen(requestKey(next.request));
  };
  // Every card stays mounted and only the current one shows, so answers typed into one survive paging away.
  return (
    <>
      {requests.map((entry, at) => (
        <div
          key={requestKey(entry.request)}
          hidden={at !== index}
          ref={(element) => {
            if (element) cards.current.set(requestKey(entry.request), element);
            else cards.current.delete(requestKey(entry.request));
          }}
        >
          <RequestCard
            {...entry}
            position={
              requests.length > 1
                ? { index: at, total: requests.length, onPrevious: () => go(-1), onNext: () => go(1) }
                : undefined
            }
          />
        </div>
      ))}
    </>
  );
}

type CardProps = PendingRequest & {
  /** Where this request sits among the open ones, when there is more than one. */
  position?: RequestPosition | undefined;
};

export function RequestCard(props: CardProps) {
  if (isSecretCard(props.request.requestId)) return <SecretCard key={requestKey(props.request)} {...props} />;
  return props.request.kind === "approval" ? (
    <ApprovalCard key={requestKey(props.request)} {...props} />
  ) : (
    <QuestionCard key={requestKey(props.request)} {...props} />
  );
}

/** Keys typed into a field are text, never a shortcut, and a held key answers only once. */
function ignoresShortcuts(event: KeyboardEvent): boolean {
  if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing) return true;
  if (event.ctrlKey || event.metaKey || event.altKey) return true;
  const target = event.target;
  if (!(target instanceof HTMLElement)) return false;
  if (target.isContentEditable || target instanceof HTMLTextAreaElement || target instanceof HTMLSelectElement)
    return true;
  return target instanceof HTMLInputElement && !["radio", "checkbox", "button", "submit"].includes(target.type);
}

/** How long the choices stay locked when nothing says whether the answer landed, and when it did. */
const UNSURE_MS = 1_500;
const SENT_MS = 8_000;

type AnswerState = { phase: "open" | "sending" | "sent"; key?: string; error?: string };

/**
 * Sends one answer. The card closes when the request does, a moment after the answer lands, so the choices stay
 * locked until then and a second click cannot answer twice. They come back if the request is still open later.
 */
function useAnswer(name: string) {
  const [state, setState] = useState<AnswerState>({ phase: "open" });
  const unlock = useRef<ReturnType<typeof setTimeout>>(undefined);
  const locked = useRef(false);
  useEffect(() => () => clearTimeout(unlock.current), []);
  const open = (error?: string) => {
    locked.current = false;
    setState({ phase: "open", ...(error ? { error } : {}) });
  };
  const send = async (key: string, answer: () => Promise<unknown>) => {
    if (locked.current) return;
    locked.current = true;
    setState({ phase: "sending", key });
    const failed = `That didn't reach ${name}. Try again.`;
    try {
      const landed = await answer();
      if (landed === false) return open(failed);
      if (landed === true) setState({ phase: "sent", key });
      unlock.current = setTimeout(open, landed === true ? SENT_MS : UNSURE_MS);
    } catch (thrown) {
      open(thrown instanceof Error && thrown.message ? `${failed} ${thrown.message}` : failed);
    }
  };
  return { ...state, locked: state.phase !== "open", send };
}

type Answer = ReturnType<typeof useAnswer>;

/** A choice in the card. While an answer is on its way it keeps focus, so the keyboard is never thrown out. */
function Choice({
  answer,
  ids,
  label,
  variant = "secondary",
  shortcut,
  title,
  onChoose,
}: {
  answer: Answer;
  /** The answers this button shows as on their way: its own, and those of a menu beside it. */
  ids: readonly string[];
  label: string;
  variant?: "primary" | "secondary";
  /** The key that does the same, shown in the button. */
  shortcut?: string;
  title?: string | undefined;
  onChoose(): void;
}) {
  const chosen = answer.key !== undefined && ids.includes(answer.key);
  const sending = chosen && answer.phase === "sending";
  // The second click of a double-click lands on whatever took the first one's place, so it never counts.
  const onClick = (event: MouseEvent) => {
    if (event.detail <= 1) onChoose();
  };
  return (
    <Button
      variant={variant}
      className="chat-request-choice"
      title={title}
      aria-disabled={answer.locked || undefined}
      aria-busy={sending || undefined}
      aria-label={label}
      aria-keyshortcuts={shortcut}
      onClick={onClick}
    >
      {sending ? <span className="spinner" aria-hidden="true" /> : null}
      {chosen && answer.phase === "sent" ? <Icon name="check" size={13} /> : null}
      <span>{label}</span>
      {shortcut ? <KeyCap>{shortcut}</KeyCap> : null}
    </Button>
  );
}

function KeyCap({ children }: { children: string }) {
  return (
    <span className="chat-request-key" aria-hidden="true">
      {children}
    </span>
  );
}

/** What went wrong with the answer. One that landed shows as a check in its button and is only read aloud. */
function AnswerNote({ answer, name }: { answer: Answer; name: string }) {
  if (answer.error)
    return (
      <p className="chat-request-note is-error" role="alert">
        {answer.error}
      </p>
    );
  return answer.phase === "sent" ? (
    <p className="sr-only" role="status">
      Answer sent. Waiting for {name} to continue.
    </p>
  ) : null;
}

/**
 * The header reads as a sentence when the title is something the agent does ("Run a command"). Any other title,
 * such as a tool's own name, is quoted in full under a plain "asks to continue".
 */
function approvalLine(name: string, title: string, command: string | undefined): { rest: string; heading?: string } {
  // A line break would read as a space in the header, and it can split one command into two.
  if (title.includes("\n")) return { rest: command ? "wants to run a command" : "asks to continue", heading: title };
  const allow = /^Allow (.+)$/u.exec(title);
  if (allow) return { rest: `wants ${allow[1]}` };
  // ZLI's own requests already name who asks.
  const named = title.startsWith(`${name} wants `) ? title.slice(name.length + 1) : undefined;
  if (named) return { rest: named };
  if (
    title.length <= 80 &&
    /^(Run|Change|Use|Answer|Act|Edit|Write|Read|Create|Delete|Move|Search|Fetch) /u.test(title)
  )
    return { rest: `wants to ${title.charAt(0).toLowerCase()}${title.slice(1)}` };
  if (command) return { rest: "wants to run a command", ...(title === command ? {} : { heading: title }) };
  return { rest: "asks to continue", heading: title };
}

/** Fields that are the target itself: the first one leads, large and without a label. */
const TARGETS = new Set(["Command", "File", "Notebook", "Path", "URL"]);
/** Several edits in one request are numbered: "Replace 2", "With 2". */
function editClass(label: string): string | undefined {
  const side = /^(Replace|With|Content)(?: \d+)?$/u.exec(label)?.[1];
  return side && (side === "Replace" ? "is-removed" : "is-added");
}

type WiderChoice = Exclude<MenuEntry, "separator">;
const FULL_ACCESS = "zli:full-access";

function ApprovalCard({ request, provider, displayName, buddy, chat, position, onRespond, onFullAccess }: CardProps) {
  const view = useMemo(() => describeApproval(provider, request.payload), [provider, request.payload]);
  const name = buddy?.name ?? displayName;
  const id = useId();
  const answer = useAnswer(name);
  const choose = (choice: RequestChoice) => void answer.send(choice.key, () => onRespond(choice.decision));

  // Only an answer to this one request takes the main spot; a provider that offers no such choice gets none.
  const once = view.choices.find((choice) => choice.allows && !choice.wider);
  // Codex often offers no plain decline, only one that also stops the turn; that is then the way to say no.
  const decline =
    view.choices.find((choice) => !choice.allows && !choice.wider) ??
    view.choices.find((choice) => choice.tone === "danger");
  const wider: WiderChoice[] = view.choices
    .filter((choice) => choice !== once && choice !== decline)
    .map((choice) => ({
      id: choice.key,
      label: choice.label,
      icon: choice.allows ? "message" : choice.tone === "danger" ? "stop" : "x",
      title: choice.detail,
      run: () => choose(choice),
    }));
  if (onFullAccess)
    wider.push({
      id: FULL_ACCESS,
      label: "Give full access",
      icon: "lockOpen",
      title: `${name} will stop asking before it acts.`,
      run: () => void answer.send(FULL_ACCESS, onFullAccess),
    });

  // A tool's or an app's own "command" input is not a command ZLI knows will run, so it keeps its label.
  const labelled = view.title.startsWith("Use ") || request.payload.kind === "app-action";
  const lead = view.fields.find(({ label }) => TARGETS.has(label) && !(label === "Command" && labelled));
  const fields = view.fields.filter((field) => field !== lead);
  const command = lead?.label === "Command" ? lead.value : undefined;
  const { rest, heading } = approvalLine(name, view.title, command);
  const lines = [heading ?? "", ...view.fields.map((field) => field.value)]
    .filter(Boolean)
    .reduce((count, value) => count + value.split("\n").length, 0);

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (ignoresShortcuts(event)) return;
    const key = event.key.toLowerCase();
    const choice = key === "y" ? once : key === "n" ? decline : undefined;
    if (!choice) return;
    event.preventDefault();
    choose(choice);
  };

  return (
    <section
      className="step-dock chat-request is-approval"
      aria-label="Approval request"
      aria-describedby={`${id}-title`}
      tabIndex={-1}
      onKeyDown={onKeyDown}
    >
      <DockShape />
      <RequestHead
        id={`${id}-title`}
        asker={{ provider, buddy }}
        chat={chat}
        title={
          <>
            <strong>{name}</strong> <span className="chat-request-does">{rest}</span>
          </>
        }
        position={position}
      />
      <RequestBody
        label="Full request"
        lines={lines}
        answers={
          <>
            <AnswerNote answer={answer} name={name} />
            <div className="chat-request-main">
              {decline ? (
                <Choice
                  answer={answer}
                  ids={[decline.key]}
                  label={decline.label}
                  shortcut="N"
                  onChoose={() => choose(decline)}
                />
              ) : null}
              {once ? (
                <span className={cx("chat-request-split", wider.length > 0 && "has-menu")}>
                  <Choice
                    answer={answer}
                    ids={[once.key, ...wider.map((choice) => choice.id)]}
                    label={once.label}
                    variant="primary"
                    shortcut="Y"
                    onChoose={() => choose(once)}
                  />
                  {wider.length > 0 ? (
                    <MenuButton
                      label={`More ways to ${once.label.toLowerCase()}`}
                      icon="chevronDown"
                      className="chat-request-more"
                      items={[
                        {
                          id: once.key,
                          label: /^(Approve|Allow)$/u.test(once.label) ? `${once.label} once` : once.label,
                          icon: "check" as const,
                          run: () => choose(once),
                        },
                        ...wider,
                      ].map((choice) => ({ ...choice, disabled: answer.locked }))}
                    />
                  ) : null}
                </span>
              ) : (
                wider.map((choice) => (
                  <Choice
                    key={choice.id}
                    answer={answer}
                    ids={[choice.id]}
                    label={choice.label}
                    title={choice.title}
                    onChoose={choice.run}
                  />
                ))
              )}
            </div>
          </>
        }
      >
        {heading ? (
          <p className="chat-request-heading">
            <Lines text={heading} />
          </p>
        ) : null}
        {view.fields.length > 0 ? (
          <dl className="chat-request-fields">
            {lead ? (
              <div className="chat-request-lead">
                <dt className="sr-only">{lead.label}</dt>
                <dd className="chat-request-term">
                  <Lines text={lead.value} />
                </dd>
              </div>
            ) : null}
            {fields.map((field) => (
              <FieldRow key={field.label} field={field} />
            ))}
          </dl>
        ) : null}
        {view.silent ? (
          <p className="chat-request-missing">
            {name} sent nothing more with this request. Check the last step in the chat before you answer.
          </p>
        ) : null}
      </RequestBody>
    </section>
  );
}

function FieldRow({ field }: { field: RequestField }) {
  return (
    <div className={cx("chat-request-field", field.value.includes("\n") && "is-block")}>
      <dt>{field.label}</dt>
      <dd className={cx(field.mono && "is-mono", editClass(field.label))}>
        {field.mono ? <Lines text={field.value} /> : field.value}
      </dd>
    </div>
  );
}

/** Code with each wrapped line indented under its start, so a wrap never reads as a new command. */
function Lines({ text }: { text: string }) {
  return text.split(/(?<=\n)/u).map((line, index) => (
    // biome-ignore lint/suspicious/noArrayIndexKey: the lines of one fixed text never reorder.
    <span key={index} className="chat-request-line">
      {line}
    </span>
  ));
}

/** With more questions than this, only the open tab has its name; the others shrink to their number. */
const MAX_NAMED_TABS = 4;
/** How much wider than the others the open tab is then. */
const OPEN_TAB_GROWTH = 3;

/**
 * Several questions are asked one at a time, the way a person would ask them, with a tab for each so any can be
 * revisited. Picking a choice moves on by itself; a typed answer moves on with Next or Enter. Digits pick.
 */
function QuestionCard({ request, provider, displayName, projectId, buddy, chat, position, onAnswer }: CardProps) {
  const questions = useMemo(() => describeQuestions(request.payload), [request.payload]);
  const name = buddy?.name ?? displayName;
  const id = useId();
  const [answers, setAnswers] = useState<Record<string, string>>({});
  // Typed words can match a choice on the way to a longer answer, so they stay in the field until one is picked.
  const [typed, setTyped] = useState<Record<string, boolean>>({});
  const [step, setStep] = useState(0);
  const answer = useAnswer(name);
  const cardRef = useRef<HTMLElement>(null);
  const focusedInside = useRef(false);
  const arrowed = useRef(false);
  const last = questions.length - 1;
  const at = Math.min(step, last);
  const current = questions[at];
  const answered = (key: string | undefined) => (key ? (answers[key] ?? "").trim().length > 0 : false);
  const open = questions.flatMap((question, index) => (answered(question.id) ? [] : [index + 1]));
  const complete = open.length === 0;
  const set = (key: string, value: string, byTyping: boolean) => {
    if (answer.locked) return;
    setAnswers((existing) => ({ ...existing, [key]: value }));
    setTyped((existing) => ({ ...existing, [key]: byTyping }));
  };
  const next = () => {
    if (!answered(current?.id)) return;
    if (at < last) setStep(at + 1);
    else if (complete) void answer.send("answers", () => onAnswer(answers));
  };
  const pick = (key: string, value: string) => {
    set(key, value, false);
    // Arrow keys walk through the choices, so only a real pick moves on, after a beat to show the choice.
    if (at < last && !arrowed.current)
      window.setTimeout(() => setStep((shown) => (shown === at ? shown + 1 : shown)), 160);
  };

  // The picked row unmounts with its question; focus goes back to the card so digits keep working.
  // biome-ignore lint/correctness/useExhaustiveDependencies: runs when the question changes.
  useEffect(() => {
    if (focusedInside.current && document.activeElement === document.body)
      cardRef.current?.focus({ preventScroll: true });
  }, [at]);

  if (!current) return null;

  const onKeyDown = (event: KeyboardEvent<HTMLElement>) => {
    if (event.key === "Enter") {
      if (event.defaultPrevented || event.repeat || event.nativeEvent.isComposing || event.shiftKey) return;
      const target = event.target;
      if (target instanceof HTMLButtonElement || target instanceof HTMLTextAreaElement) return;
      event.preventDefault();
      next();
      return;
    }
    if (ignoresShortcuts(event) || !/^[1-9]$/u.test(event.key)) return;
    const option = current.options[Number(event.key) - 1];
    if (!option) return;
    event.preventDefault();
    pick(current.id, option.label);
  };

  const several = questions.length > 1;
  const nextLabel = at < last ? "Next" : several ? "Send answers" : "Send answer";
  const tabbed = several && questions.length <= MAX_DOCK_TABS;
  const named = tabbed && questions.length <= MAX_NAMED_TABS;
  // A card shown outside its chat leads with that chat's name, which is too long to share a line with the buttons.
  const inFoot = several && !chat;
  const grow = named ? 1 : OPEN_TAB_GROWTH;
  const head = (
    <RequestHead
      id={`${id}-title`}
      asker={{ provider, buddy }}
      chat={chat}
      inFoot={inFoot}
      title={
        <>
          <strong>{name}</strong>{" "}
          {inFoot
            ? named
              ? "asks"
              : `asks · ${questions.length - open.length} of ${questions.length} answered`
            : several
              ? `has ${questions.length} questions`
              : "has a question"}
        </>
      }
      position={position}
    />
  );

  return (
    <section
      ref={cardRef}
      className="step-dock chat-request is-question"
      aria-label="Input request"
      aria-describedby={`${id}-title`}
      tabIndex={-1}
      onKeyDownCapture={(event) => {
        arrowed.current = event.key.startsWith("Arrow");
      }}
      onClickCapture={ignoreRepeatClick}
      onPointerDownCapture={() => {
        arrowed.current = false;
      }}
      onKeyDown={onKeyDown}
      onFocus={() => {
        focusedInside.current = true;
      }}
      onBlur={(event) => {
        if (event.relatedTarget instanceof Node && !event.currentTarget.contains(event.relatedTarget))
          focusedInside.current = false;
      }}
    >
      <DockShape selected={tabbed ? at : 0} count={tabbed ? questions.length : 1} grow={tabbed ? grow : 1} />
      {tabbed ? (
        <DockTabs
          id={id}
          label="Questions"
          selected={String(at)}
          grow={grow}
          onSelect={(tab) => setStep(Number(tab))}
          tabs={questions.map((question, index) => {
            const done = answered(question.id);
            const topic = question.header ?? `Question ${index + 1}`;
            const label = named || index === at ? topic : null;
            return {
              id: String(index),
              label,
              name: done ? `${topic}, answered` : topic,
              title: topic,
              icon: done ? (
                <Icon name="check" size={15} />
              ) : label && !question.header ? null : (
                <span className="step-dock-number" aria-hidden="true">
                  {index + 1}
                </span>
              ),
              state: done ? "done" : index === at ? "now" : "todo",
            };
          })}
        />
      ) : null}
      {inFoot ? null : head}
      <form
        className="chat-request-form"
        onSubmit={(event) => {
          event.preventDefault();
          next();
        }}
      >
        <RequestBody
          key={current.id}
          panel={tabbed ? dockPanelProps(id, String(at)) : undefined}
          answers={
            <>
              <AnswerNote answer={answer} name={name} />
              <div className="chat-request-main">
                {inFoot ? head : null}
                {at === last && answered(current.id) && !complete ? (
                  <span className="sr-only">
                    {open.length === 1 ? `Question ${open[0]} still needs` : `Questions ${open.join(", ")} still need`}{" "}
                    an answer.
                  </span>
                ) : null}
                {at > 0 ? (
                  <Button variant="ghost" className="chat-request-choice" onClick={() => setStep(at - 1)}>
                    Back
                  </Button>
                ) : null}
                <Button
                  type="submit"
                  aria-label={nextLabel}
                  variant="primary"
                  className="chat-request-choice"
                  disabled={at < last ? !answered(current.id) : !complete}
                  aria-disabled={answer.locked || undefined}
                  aria-busy={answer.phase === "sending" || undefined}
                >
                  {answer.phase === "sending" ? <span className="spinner" aria-hidden="true" /> : null}
                  {answer.phase === "sent" ? <Icon name="check" size={13} /> : null}
                  <span>{nextLabel}</span>
                </Button>
              </div>
            </>
          }
        >
          <Question
            question={current}
            projectId={projectId}
            topic={
              several
                ? `${current.header ? `${current.header} ·` : "Question"} ${at + 1} of ${questions.length}`
                : current.header
            }
            stepped={tabbed}
            value={answers[current.id] ?? ""}
            typed={typed[current.id] ?? false}
            onType={(key, value) => set(key, value, true)}
            onPick={pick}
          />
        </RequestBody>
      </form>
    </section>
  );
}

/** A pick and Next both move on, so the second click of a double-click would answer the question after it. */
function ignoreRepeatClick(event: MouseEvent) {
  if (event.detail > 1) event.preventDefault();
}

function Question({
  question,
  projectId,
  topic,
  stepped,
  value,
  typed,
  onType,
  onPick,
}: {
  question: InputQuestion;
  projectId: string | undefined;
  topic: string | undefined;
  /** The tabs above already show the topic, so it is only read aloud. */
  stepped: boolean;
  value: string;
  /** The value was typed, even when it reads the same as a choice. */
  typed: boolean;
  onType(id: string, value: string): void;
  onPick(id: string, value: string): void;
}) {
  const picked = typed ? undefined : question.options.find((option) => option.label === value)?.label;
  const group = useId();
  const box = useRef<HTMLInputElement>(null);
  // Read when the key is saved, which can be after more was typed.
  const own = useRef("");
  own.current = picked === undefined ? value : "";
  const pastedSecrets = usePastedSecrets({
    projectId,
    masked: question.secret,
    box,
    onText: (pasted) => onType(question.id, insertAtCaret(box.current, own.current, pasted)),
  });
  return (
    <fieldset className="chat-request-question">
      <legend>
        {topic && topic !== question.question ? (
          <span className={stepped ? "sr-only" : "chat-request-topic"}>{topic}</span>
        ) : null}
        <span className="chat-request-ask">{question.question}</span>
      </legend>
      {question.options.map((option, index) => (
        <label key={option.label} className={cx("chat-request-option", picked === option.label && "is-picked")}>
          <input
            className="sr-only"
            type="radio"
            name={group}
            checked={picked === option.label}
            onChange={() => onPick(question.id, option.label)}
          />
          <span className="chat-request-digit" aria-hidden="true">
            {picked === option.label ? <Icon name="check" size={13} /> : index < 9 ? index + 1 : null}
          </span>
          <span className="chat-request-option-text">
            <span className="chat-request-option-label">{option.label}</span>
            {option.description ? <span className="chat-request-option-detail">{option.description}</span> : null}
          </span>
        </label>
      ))}
      {pastedSecrets.notice}
      {question.allowOther ? (
        <label className="chat-request-other">
          <span className="chat-request-digit" aria-hidden="true">
            <Icon name="pencil" size={13} />
          </span>
          <input
            ref={box}
            onPaste={pastedSecrets.hold}
            type={question.secret ? "password" : "text"}
            autoComplete="off"
            aria-label={question.options.length > 0 ? `${question.question}, other answer` : question.question}
            placeholder={question.options.length > 0 ? "Or type your own answer" : "Your answer"}
            value={picked === undefined ? value : ""}
            onChange={(event) => onType(question.id, event.target.value)}
          />
        </label>
      ) : null}
    </fieldset>
  );
}
