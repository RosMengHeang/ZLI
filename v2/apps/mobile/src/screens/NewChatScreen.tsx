import { reasoningLevels } from "@zli-v2/client-runtime";
import { type GitBranchesResult, type PermissionMode, startingPermission } from "@zli-v2/contracts";
import { type ComponentRef, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ActivityIndicator,
  KeyboardAvoidingView,
  ScrollView,
  StyleSheet,
  Text,
  TextInput,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { attachmentUploads } from "../lib/attachments.js";
import { type BranchTarget, branchChoices, filterBranches } from "../lib/branches.js";
import { composeMessage, hasMessage, saidText } from "../lib/composerChips.js";
import { changeChips, leaveFailure, returnDraft, takeDraft, useDraft } from "../lib/drafts.js";
import { type LaunchStep, launchAgent, type Placement, sendCommand, waitForProject } from "../lib/launch.js";
import {
  branchSuffix,
  checkoutWorktree,
  installedProviders,
  readyWorktrees,
  safeBranchName,
  suggestedBranch,
} from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { newId } from "../platform.js";
import { mono, radius, space, TAP, type, useChatText, usePalette } from "../theme.js";
import { PasteImageButton, PhotoStrip, useClipboardImage, usePhotoDrafts } from "../ui/AttachPhotos.js";
import { ChipStrip, ComposerMenu, useComposerMenu } from "../ui/ComposerMenu.js";
import {
  EmptyState,
  Field,
  Header,
  IconButton,
  Notice,
  Sheet,
  SheetOption,
  ShimmerText,
  Tappable,
} from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { type FoundProvider, ModelChip, type ModelChoice, ModelPicker } from "../ui/ModelPicker.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { ConnectionBanner } from "./ConnectionBanner.js";

type SheetKind = "project" | "branch" | "model";
/** Where the chat works: a new branch, or one of the project's branches. */
type Target = { kind: "new" } | BranchTarget;
type BranchRead =
  | { kind: "loading" }
  | { kind: "loaded"; result: GitBranchesResult }
  | { kind: "failed"; message: string };

/** What the desktop calls a chat outside every project. */
const NO_PROJECT = "No project";

const stepLabels: Record<LaunchStep | "opening-folder", string> = {
  "opening-folder": "Opening the folder for chats without a project",
  "creating-worktree": "Making the worktree",
  "starting-agent": "Starting the agent",
};

/**
 * A new chat as a setup card and the message box. The card holds the project, and in a sunken well the two choices
 * that matter: the branch (any branch the project has, or a new one) and the model (any installed agent, with its
 * reasoning and permissions). Send starts the agent there and hands it the message.
 */
export function NewChatScreen({ projectId }: { projectId?: string }) {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const chatText = useChatText();
  const insets = useSafeAreaInsets();
  const { height } = useWindowDimensions();
  const projection = snapshot.projection;
  const providers = installedProviders(projection);
  const projects = projection?.projects ?? [];

  const [chosenProject, setChosenProject] = useState(projectId);
  const [withoutProject, setWithoutProject] = useState(false);
  const [chosenTarget, setTarget] = useState<Target>();
  const [typedBranch, setBranch] = useState<string>();
  const suffix = useMemo(branchSuffix, []);
  const [picked, setPicked] = useState<ModelChoice>();
  const [chosenReasoning, setReasoning] = useState<string | null>();
  const { prefs, setPref } = usePrefs();
  const remembered = prefs.newChat;
  const [pickedPermission, setPermissionMode] = useState<PermissionMode>(remembered.permissionMode);
  const draftKey = `start:${projectId ?? ""}`;
  const [draft, setDraft] = useDraft(draftKey);
  const [focused, setFocused] = useState(false);
  const [sheet, setSheet] = useState<SheetKind>();
  const [query, setQuery] = useState("");
  const [branches, setBranches] = useState<Record<string, BranchRead>>({});
  const [step, setStep] = useState<LaunchStep | "opening-folder">();
  const [error, setError] = useState<string>();
  const openMenu = (close: () => void, character: "@" | "/") => {
    close();
    menuRef.current?.(character);
    // The keyboard cannot open under the sheet, so the box takes focus once that is gone.
    setTimeout(() => setCaretAt((count) => count + 1), 250);
  };
  const menuRef = useRef<((character: "@" | "/") => void) | undefined>(undefined);
  const drafts = usePhotoDrafts(setError, draftKey, (close) => (
    <>
      <SheetOption
        icon="folder"
        label="Project files and context"
        description="Or type @ for files, # for chats and changes, $ for skills"
        disabled={!project}
        onPress={() => openMenu(close, "@")}
      />
      <SheetOption
        icon="zap"
        label="Saved prompts"
        description="Or type / at the start of a message"
        onPress={() => openMenu(close, "/")}
      />
    </>
  ));
  const clipboardImage = useClipboardImage(focused);
  const waiting = useRef<AbortController | undefined>(undefined);
  useEffect(() => () => waiting.current?.abort(), []);

  // The project list can arrive after the screen opens, so an unpicked project follows the first one.
  const canScratch = snapshot.capabilities.scratch;
  const noProject = canScratch && (withoutProject || projects.length === 0);
  const project = noProject
    ? undefined
    : (projects.find((candidate) => candidate.projectId === chosenProject) ?? projects[0]);
  const worktrees = project && projection ? readyWorktrees(projection, project) : [];
  const checkout = project && projection ? checkoutWorktree(projection, project) : undefined;
  const noGit = project?.git === false;
  // Branches are read through a worktree the project already has; the checkout reads them best.
  const reader = checkout ?? worktrees[0];
  const read = project ? branches[project.projectId] : undefined;

  const [caretAt, setCaretAt] = useState(0);
  const input = useRef<ComponentRef<typeof TextInput>>(null);
  useEffect(() => {
    if (caretAt > 0) input.current?.focus();
  }, [caretAt]);
  const picksFrom =
    chosenTarget?.kind === "existing" ? chosenTarget.worktreeId : (reader?.worktreeId as string | undefined);
  const menu = useComposerMenu({
    draftKey,
    draft,
    setDraft,
    enabled: true,
    worktreeId: picksFrom,
    projectId: project?.projectId,
    provider: picked?.provider ?? remembered.provider ?? providers[0]?.provider,
  });
  const { chips } = menu;
  menuRef.current = menu.open;
  /** Files and context belong to the project they were picked in. */
  const dropPicks = () => changeChips(draftKey, (current) => current.filter((chip) => chip.kind === "skill"));

  const loadBranches = useCallback(async () => {
    if (!project || !reader || noGit) return;
    const key = project.projectId;
    setBranches((current) => ({ ...current, [key]: { kind: "loading" } }));
    const outcome = await sendCommand(
      link,
      { type: "review.git.branches", worktreeId: reader.worktreeId },
      "The desktop did not list the branches.",
    );
    setBranches((current) => ({
      ...current,
      [key]: outcome.ok
        ? { kind: "loaded", result: outcome.result as GitBranchesResult }
        : { kind: "failed", message: outcome.error },
    }));
  }, [link, project, reader, noGit]);

  const online = snapshot.state.kind === "online";
  // A pasted key is held back before the menu sees it. What passes goes on through the menu, which follows the caret.
  const pastedSecrets = usePastedSecrets({
    draft,
    setDraft: menu.inputProps.onChangeText,
    projectId: project?.projectId,
    online,
  });
  if (!projection) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="New chat" onBack={navigation.back} />
        <EmptyState busy title="Loading projects and agents" />
      </View>
    );
  }

  // The last model picked, while its agent is still installed; else the first agent's default.
  const rememberedChoice =
    remembered.provider && providers.some((provider) => provider.provider === remembered.provider)
      ? { provider: remembered.provider, model: remembered.model }
      : undefined;
  const choice: ModelChoice | undefined = picked ?? rememberedChoice ?? defaultChoice(providers);
  const providerEntry = providers.find((candidate) => candidate.provider === choice?.provider);
  const models = providerEntry?.models ?? [];
  const modelEntry = models.find((candidate) => candidate.id === choice?.model);
  // The saved default stays as picked. An agent that lacks it starts in Read only, and the picker says why.
  const permissionMode = startingPermission(providerEntry?.provider, pickedPermission);
  const modelLabel = modelEntry?.label ?? (providerEntry ? `${providerEntry.displayName} default` : "No agent");
  const reasoning = reasoningLevels(models, choice?.model, {}, providerEntry);
  const reasoningEffort =
    chosenReasoning === null
      ? undefined
      : [chosenReasoning, reasoning.defaultLevel].find(
          (level): level is string => level !== undefined && reasoning.levels.includes(level),
        );

  // Without a pick, the chat works in the project folder when there is one, else on a new branch.
  const target: Target =
    noGit || noProject ? { kind: "checkout" } : (chosenTarget ?? (checkout ? { kind: "checkout" } : { kind: "new" }));
  const defaultBranch = read?.kind === "loaded" ? read.result.defaultBranch : undefined;
  const newBranch = typedBranch ?? suggestedBranch(choice?.provider, () => suffix);
  const branchView = describeTarget(target, {
    checkout: checkout?.branch,
    worktrees,
    newBranch,
    base: defaultBranch,
    noGit,
  });

  const starting = step !== undefined;
  const canPick = projects.length + (canScratch ? 1 : 0) > 1;
  const hasPhotos = drafts.photos.length > 0;
  const missing =
    !project && !noProject
      ? "Add a project on the desktop to start a chat."
      : !providerEntry
        ? "Install an agent on the desktop to start a chat."
        : target.kind === "new" && !safeBranchName(newBranch)
          ? "Name the new branch."
          : undefined;
  const canSend =
    online &&
    !starting &&
    !missing &&
    !pastedSecrets.holding &&
    hasMessage(draft, drafts.photos, chips) &&
    !drafts.attaching;

  const openBranches = () => {
    setQuery("");
    setSheet("branch");
    if (read?.kind !== "loaded" && read?.kind !== "loading") void loadBranches();
  };

  const send = async () => {
    if (!(project || noProject) || !providerEntry || !choice) return;
    const placement: Placement =
      target.kind === "new"
        ? { kind: "new", branch: newBranch, base: defaultBranch }
        : target.kind === "checkout"
          ? { kind: "checkout" }
          : target.kind === "existing"
            ? { kind: "existing", worktreeId: target.worktreeId }
            : { kind: "branch", branch: target.branch };
    const controller = new AbortController();
    waiting.current = controller;
    setError(undefined);
    let place = project;
    if (!place) {
      setStep("opening-folder");
      const answer = await link.ensureScratch();
      place = "projectId" in answer ? await waitForProject(link, answer.projectId) : undefined;
      if (controller.signal.aborted) return;
      if (!place) {
        setStep(undefined);
        setError("error" in answer ? answer.error : "The desktop did not open the folder for this chat. Try again.");
        return;
      }
    }
    const outcome = await launchAgent(
      link,
      { project: place, placement, provider: providerEntry.provider, model: choice.model, permissionMode },
      newId,
      setStep,
      controller.signal,
    );
    if (controller.signal.aborted) return;
    waiting.current = undefined;
    if (!("threadId" in outcome)) {
      setStep(undefined);
      setError(outcome.error);
      return;
    }
    const taken = takeDraft(draftKey);
    const message = await composeMessage({
      text: saidText(taken.text, taken.photos),
      chips: taken.chips,
      photos: taken.photos,
      provider: providerEntry.provider,
      knownSkills: menu.knownSkills(),
    });
    const uploads = attachmentUploads(taken.photos);
    const sent = !message.ok
      ? message
      : await sendCommand(
          link,
          {
            type: "thread.queue",
            threadId: outcome.threadId,
            queueId: newId(),
            text: message.text,
            ...(choice.model ? { model: choice.model } : {}),
            ...(reasoningEffort ? { reasoningEffort } : {}),
            ...(uploads.length > 0 ? { attachments: uploads } : {}),
          },
          "The message did not reach the desktop.",
        );
    setStep(undefined);
    setPref("newChat", { provider: choice.provider, model: choice.model, permissionMode: pickedPermission });
    if (!sent.ok) {
      // This screen goes away now, so the chat that opens has the message in its box and says what went wrong.
      returnDraft(outcome.threadId, taken);
      leaveFailure(outcome.threadId, `The agent started, but your message was not sent. ${sent.error}`);
    }
    navigation.replace({ name: "agent", threadId: outcome.threadId });
  };

  const close = () => setSheet(undefined);
  const choices = read?.kind === "loaded" ? filterBranches(branchChoices(read.result, worktrees, checkout), query) : [];

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header
        title="New chat"
        onBack={navigation.back}
        actions={
          <>
            <IconButton
              icon="folder"
              label={`Project, ${project?.name ?? (noProject ? NO_PROJECT : "none")}`}
              variant="plain"
              disabled={projects.length === 0 || starting}
              onPress={() => setSheet("project")}
            />
            <IconButton
              icon="branch"
              label={`Branch, ${branchView.name}`}
              variant="plain"
              disabled={!project || noGit || starting}
              onPress={openBranches}
            />
          </>
        }
      />
      <ConnectionBanner />
      <ScrollView contentContainerStyle={local.content} keyboardShouldPersistTaps="handled">
        {project || noProject ? (
          <View style={local.intro}>
            <Text style={[local.introTitle, { color: palette.text }]}>
              {project ? "What should we build in" : "What do you need?"}
            </Text>
            <Tappable
              accessibilityRole="button"
              accessibilityLabel={`Project, ${project?.name ?? NO_PROJECT}`}
              accessibilityHint="Picks another project"
              disabled={starting || !canPick}
              onPress={() => setSheet("project")}
              focusRadius={radius.round}
              style={({ pressed }) => [
                local.projectPill,
                { backgroundColor: pressed ? palette.raised : palette.surface, borderColor: palette.border },
              ]}
            >
              <View style={[local.projectTile, { backgroundColor: palette.well }]}>
                <Icon name="folder" size={16} color={palette.text} />
              </View>
              <Text style={[local.projectName, { color: palette.text }]} numberOfLines={1}>
                {project?.name ?? NO_PROJECT}
              </Text>
              {canPick ? <Icon name="chevronDown" size={16} color={palette.muted} /> : null}
            </Tappable>
            {project ? (
              <Text style={[local.projectPath, { color: palette.dim }]} numberOfLines={1}>
                {project.path}
              </Text>
            ) : (
              <Text style={[local.noProject, { color: palette.muted }]}>
                {`The agent works in a folder ZLI keeps on ${snapshot.pairing.desktopName}, away from your code.`}
              </Text>
            )}
          </View>
        ) : (
          <EmptyState
            icon="folder"
            title="No projects yet"
            message={`Add a project in ZLI on ${snapshot.pairing.desktopName}, then start a chat in it from here.`}
          />
        )}
      </ScrollView>

      <View style={[local.dock, { paddingBottom: insets.bottom + space.sm }]}>
        {error ? <Notice tone="error" message={error} /> : null}
        {clipboardImage && drafts.room > 0 ? (
          <PasteImageButton onPress={drafts.paste} disabled={!online || drafts.attaching} />
        ) : null}
        {starting ? (
          <View style={local.status} accessibilityLiveRegion="polite">
            <ShimmerText text={stepLabels[step]} style={local.statusText} />
          </View>
        ) : project ? (
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={`Branch, ${branchView.name}, ${branchView.note}`}
            accessibilityHint="Picks a branch or a new one"
            disabled={noGit}
            onPress={openBranches}
            focusRadius={radius.sm}
            style={({ pressed }) => [local.where, pressed ? { opacity: 0.6 } : null]}
          >
            <Icon name="branch" size={15} color={palette.muted} />
            <Text style={[local.whereBranch, { color: palette.text }]} numberOfLines={1}>
              {branchView.name}
            </Text>
            <Text style={[local.whereNote, { color: palette.dim }]} numberOfLines={1}>
              {branchView.note}
            </Text>
            {noGit ? null : <Icon name="chevronRight" size={14} color={palette.dim} />}
          </Tappable>
        ) : null}
        {missing && (project || noProject) && !starting ? (
          <Text style={[local.status, local.statusText, { color: palette.muted }]}>{missing}</Text>
        ) : null}
        <View
          style={[
            local.composer,
            { backgroundColor: palette.surface, borderColor: focused ? palette.borderStrong : palette.border },
          ]}
        >
          {pastedSecrets.notice}
          <PhotoStrip photos={drafts.photos} attaching={drafts.attaching} onRemove={drafts.remove} />
          <ChipStrip chips={chips} onRemove={menu.removeChip} />
          {focused && !starting ? <ComposerMenu view={menu.menu} /> : null}
          <TextInput
            ref={input}
            accessibilityLabel="First message"
            value={draft}
            {...menu.inputProps}
            onChangeText={pastedSecrets.onChangeText}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            placeholder={hasPhotos ? "Say what to do with them" : "Describe the task"}
            placeholderTextColor={palette.dim}
            selectionColor={palette.accent}
            cursorColor={palette.accent}
            multiline
            editable={!starting && !pastedSecrets.holding}
            style={[local.input, chatText, { color: palette.text }]}
          />
          <View style={local.footer}>
            <IconButton
              icon="plus"
              label="Add photos, files or context"
              variant="plain"
              busy={drafts.attaching}
              disabled={!online || starting}
              onPress={drafts.openSheet}
            />
            <View style={[local.rule, { backgroundColor: palette.borderStrong }]} />
            <View style={local.chips}>
              {providerEntry ? (
                <ModelChip
                  model={choice?.model}
                  label={modelLabel}
                  levels={reasoning.levels}
                  effort={reasoningEffort}
                  permission={permissionMode}
                  disabled={starting}
                  onPress={() => setSheet("model")}
                />
              ) : null}
            </View>
            <IconButton
              icon="arrowUp"
              label="Start the chat"
              variant="primary"
              busy={starting}
              disabled={!canSend}
              onPress={() => void send()}
            />
          </View>
        </View>
      </View>

      <Sheet visible={sheet === "project"} title="Project" onClose={close}>
        <ScrollView style={{ maxHeight: height * 0.6 }}>
          {canScratch ? (
            <SheetOption
              icon="message"
              label={NO_PROJECT}
              description="A question or a small task, away from your code"
              checked={noProject}
              onPress={() => {
                setWithoutProject(true);
                dropPicks();
                setTarget(undefined);
                close();
              }}
            />
          ) : null}
          {projects.map((candidate) => (
            <SheetOption
              key={candidate.projectId}
              icon="folder"
              label={candidate.name}
              description={candidate.path}
              checked={candidate.projectId === project?.projectId}
              onPress={() => {
                setWithoutProject(false);
                if (candidate.projectId !== project?.projectId) dropPicks();
                setChosenProject(candidate.projectId);
                setTarget(undefined);
                close();
              }}
            />
          ))}
        </ScrollView>
      </Sheet>

      <Sheet visible={sheet === "branch"} title="Branch" subtitle={project?.name} onClose={close}>
        <View style={local.search}>
          <Field
            placeholder="Find a branch"
            value={query}
            onChangeText={setQuery}
            autoCapitalize="none"
            autoCorrect={false}
            monospace
          />
        </View>
        <ScrollView style={{ maxHeight: height * 0.5 }} keyboardShouldPersistTaps="handled">
          <SheetOption
            icon="plus"
            label="New branch"
            description={`Its own worktree, from ${defaultBranch ?? "the default branch"}`}
            checked={target.kind === "new"}
            onPress={() => setTarget({ kind: "new" })}
          />
          {target.kind === "new" ? (
            <View style={local.newBranch}>
              <Field
                label="Name"
                monospace
                value={newBranch}
                onChangeText={setBranch}
                autoCapitalize="none"
                autoCorrect={false}
                {...(safeBranchName(newBranch) ? {} : { error: "Use letters, numbers, dashes, dots or slashes." })}
              />
            </View>
          ) : null}
          {!reader ? (
            <Text style={[local.sheetNote, { color: palette.muted }]}>
              The desktop lists branches once the project has a worktree or its folder is open in ZLI.
            </Text>
          ) : read?.kind === "loading" || read === undefined ? (
            <View style={local.loading}>
              <ActivityIndicator size="small" color={palette.muted} />
              <Text style={[local.sheetNote, { color: palette.muted }]}>Reading branches</Text>
            </View>
          ) : read.kind === "failed" ? (
            <View style={local.sheetPad}>
              <Notice
                tone="error"
                message={read.message}
                action={{ label: "Try again", onPress: () => void loadBranches() }}
              />
            </View>
          ) : choices.length === 0 ? (
            <Text style={[local.sheetNote, { color: palette.muted }]}>{`No branch matches "${query.trim()}".`}</Text>
          ) : (
            choices.map((entry) => {
              const note = [entry.isDefault ? "Default" : undefined, entry.note].filter(Boolean).join(" · ");
              return (
                <SheetOption
                  key={entry.branch}
                  icon="branch"
                  label={entry.branch}
                  labelMono
                  {...(note ? { description: note } : {})}
                  checked={sameTarget(target, entry.target)}
                  disabled={entry.unavailable}
                  onPress={() => {
                    setTarget(entry.target);
                    close();
                  }}
                />
              );
            })
          )}
        </ScrollView>
      </Sheet>

      <ModelPicker
        visible={sheet === "model"}
        onClose={close}
        providers={providers}
        value={choice ?? { provider: "", model: undefined }}
        onModel={(next) => {
          setPicked(next);
          setReasoning(undefined);
        }}
        levels={reasoning.levels}
        defaultLevel={reasoning.defaultLevel}
        effort={reasoningEffort}
        onEffort={setReasoning}
        permission={permissionMode}
        onPermission={setPermissionMode}
      />
      {drafts.sheet}
    </KeyboardAvoidingView>
  );
}

/** The first agent's default model, or the model it marks as its default. */
function defaultChoice(providers: readonly FoundProvider[]): ModelChoice | undefined {
  const first = providers[0];
  if (!first) return undefined;
  return { provider: first.provider, model: first.models?.find((model) => model.isDefault)?.id };
}

function sameTarget(left: Target, right: BranchTarget): boolean {
  if (left.kind !== right.kind) return false;
  if (left.kind === "existing" && right.kind === "existing") return left.worktreeId === right.worktreeId;
  if (left.kind === "branch" && right.kind === "branch") return left.branch === right.branch;
  return true;
}

/** The branch block's words for where the chat will work. */
function describeTarget(
  target: Target,
  context: {
    checkout: string | undefined;
    worktrees: readonly { worktreeId: string; branch: string }[];
    newBranch: string;
    base: string | undefined;
    noGit: boolean;
  },
): { name: string; note: string } {
  if (context.noGit) return { name: "Project folder", note: "No Git here, so it works in the folder" };
  switch (target.kind) {
    case "new":
      return { name: context.newBranch, note: `New branch from ${context.base ?? "the default branch"}` };
    case "checkout":
      return {
        name: context.checkout && context.checkout !== "HEAD" ? context.checkout : "Current checkout",
        note: "In the project folder",
      };
    case "existing":
      return {
        name: context.worktrees.find((worktree) => worktree.worktreeId === target.worktreeId)?.branch ?? "Worktree",
        note: "In its worktree",
      };
    case "branch":
      return { name: target.branch, note: "In a new worktree on this branch" };
  }
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { flexGrow: 1, justifyContent: "center", padding: space.xl },
  intro: { alignItems: "center", gap: space.sm },
  introTitle: { ...type.largeTitle, fontWeight: "600", letterSpacing: -0.3, textAlign: "center" },
  projectPill: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    maxWidth: "100%",
    minHeight: TAP + 4,
    paddingLeft: space.xs + 2,
    paddingRight: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  projectTile: { width: 34, height: 34, borderRadius: 17, alignItems: "center", justifyContent: "center" },
  projectName: { ...type.headline, fontWeight: "600", flexShrink: 1 },
  noProject: { ...type.meta, textAlign: "center" },
  projectPath: { fontFamily: mono, ...type.micro, maxWidth: "100%" },
  where: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    alignSelf: "flex-start",
    maxWidth: "100%",
    minHeight: TAP - 8,
    paddingHorizontal: space.sm,
  },
  whereBranch: { fontFamily: mono, ...type.meta, flexShrink: 1 },
  whereNote: { ...type.caption, flexShrink: 1 },
  dock: { paddingHorizontal: space.md, paddingTop: space.xs, gap: space.sm },
  status: { paddingHorizontal: space.sm },
  statusText: { ...type.meta },
  composer: {
    paddingHorizontal: space.xs + 2,
    paddingTop: space.xs,
    paddingBottom: space.xs,
    borderRadius: radius.composer,
    borderWidth: StyleSheet.hairlineWidth,
  },
  input: { minHeight: TAP, maxHeight: 160, paddingHorizontal: space.md, paddingTop: 11, paddingBottom: 6 },
  footer: { flexDirection: "row", alignItems: "center", gap: 2 },
  rule: { width: StyleSheet.hairlineWidth, height: 18, marginHorizontal: space.xs },
  chips: { flex: 1, minWidth: 0, flexDirection: "row", overflow: "hidden" },
  search: { paddingHorizontal: space.md, paddingBottom: space.sm },
  newBranch: { paddingHorizontal: space.md, paddingBottom: space.sm },
  sheetNote: { ...type.meta, paddingHorizontal: space.lg, paddingVertical: space.md },
  sheetPad: { padding: space.md },
  loading: { flexDirection: "row", alignItems: "center", paddingLeft: space.lg },
});
