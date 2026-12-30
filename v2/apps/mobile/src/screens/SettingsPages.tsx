import type { BuddyProjection, BuddyQuality, BuddySettings } from "@zli-v2/contracts";
import Constants from "expo-constants";
import { memo, type ReactNode, useCallback, useDeferredValue, useMemo, useState } from "react";
import { Alert, KeyboardAvoidingView, Platform, ScrollView, StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useAppLock } from "../AppLock.js";
import { demoMode } from "../demo.js";
import { useConnectionLabel, useLink } from "../LinkContext.js";
import { updateView } from "../lib/appUpdates.js";
import { QUALITY_LEVELS } from "../lib/buddyTeam.js";
import { sendCommand } from "../lib/launch.js";
import { unpairFromDesktop } from "../lib/pairing.js";
import { PALETTES, type Palette } from "../lib/palettes.js";
import { PERMISSIONS } from "../lib/permissions.js";
import {
  CHAT_TEXT,
  type DarkThemeName,
  glassTabBar,
  type NewChatPrefs,
  type Prefs,
  type ThemeName,
} from "../lib/prefs.js";
import { routeBadge } from "../lib/routes.js";
import { type SettingsPage, useNavigation } from "../navigation.js";
import { type NotificationAccess, openSystemSettings, useNotificationAccess } from "../notifications.js";
import { usePrefs } from "../PrefsContext.js";
import { createSocket, newId, random } from "../platform.js";
import { GUTTER, mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { BuddyFace } from "../ui/BuddyFace.js";
import {
  Button,
  Header,
  IconButton,
  Notice,
  Row,
  Section,
  Segmented,
  StatusText,
  Tappable,
  Toggle,
} from "../ui/components.js";
import { Icon } from "../ui/Icon.js";
import { Markdown } from "../ui/Markdown.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { useUpdateStatus } from "../useAppUpdates.js";
import { useLinkPart } from "../useLinkPart.js";
import { NotificationPrivacy } from "./NotificationPrivacy.js";

/** The names the desktop's Appearance settings give its themes. */
export const THEME_NAMES: Record<ThemeName, string> = {
  light: "Light",
  dark: "Dark",
  midnight: "Midnight",
  tide: "Tide",
};

const THEME_HINTS: Record<ThemeName | "system", string> = {
  system: "Follows the phone",
  light: "Black on white",
  dark: "Pure black, for OLED",
  midnight: "Soft charcoal",
  tide: "Deep ocean blue",
};

const TITLES: Record<SettingsPage, string> = {
  appearance: "Appearance",
  chat: "Chat",
  notifications: "Notifications",
  providers: "Providers",
  desktop: "Paired desktop",
  buddies: "Buddies",
  about: "About",
};

export function SettingsPageScreen({
  page,
  onForget,
}: {
  page: SettingsPage;
  onForget: (notice?: string) => Promise<void>;
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  return (
    // An iPhone's list makes room for the keyboard itself, and scrolls to the field being typed in.
    <KeyboardAvoidingView
      behavior="padding"
      enabled={Platform.OS === "android"}
      style={[local.screen, { backgroundColor: palette.canvas }]}
    >
      <Header title={TITLES[page]} onBack={navigation.back} />
      <ScrollView
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
      >
        {page === "appearance" ? (
          <AppearancePage />
        ) : page === "chat" ? (
          <ChatPage />
        ) : page === "notifications" ? (
          <NotificationsPage />
        ) : page === "providers" ? (
          <ProvidersPage />
        ) : page === "buddies" ? (
          <BuddiesPage />
        ) : page === "about" ? (
          <AboutPage />
        ) : (
          <DesktopPage onForget={onForget} />
        )}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

function AppearancePage() {
  const palette = usePalette();
  const { prefs, setPref } = usePrefs();
  const choices: (ThemeName | "system")[] = ["system", "light", "dark", "midnight", "tide"];
  return (
    <>
      <View style={local.group}>
        <Text accessibilityRole="header" style={[local.groupTitle, { color: palette.muted }]}>
          Theme
        </Text>
        <View accessibilityRole="radiogroup" accessibilityLabel="Theme" style={local.tiles}>
          {choices.map((choice) => (
            <ThemeTile
              key={choice}
              choice={choice}
              night={prefs.darkTheme}
              selected={prefs.theme === choice}
              onPress={() => setPref("theme", choice)}
            />
          ))}
        </View>
        <Text style={[local.footer, { color: palette.muted }]}>
          The same themes as the desktop, kept on this phone.
        </Text>
      </View>

      {prefs.theme === "system" ? (
        <Section title="At night" footer="The theme System uses while the phone is in dark mode.">
          <View style={local.control}>
            <Segmented<DarkThemeName>
              label="Theme at night"
              value={prefs.darkTheme}
              onChange={(value) => setPref("darkTheme", value)}
              options={[
                { value: "dark", label: "Dark" },
                { value: "midnight", label: "Midnight" },
                { value: "tide", label: "Tide" },
              ]}
            />
          </View>
        </Section>
      ) : null}

      <Section
        title="Bottom bar"
        footer={
          Platform.OS === "ios"
            ? "Glass is the iPhone default. It floats over the screen and blurs what scrolls under it."
            : "Standard is the Android default. Glass floats over the screen, and the list scrolls under it."
        }
      >
        <View style={local.control}>
          <Segmented<"standard" | "glass">
            label="Bottom bar"
            value={glassTabBar(prefs.tabBar, Platform.OS) ? "glass" : "standard"}
            onChange={(value) => setPref("tabBar", value)}
            options={[
              { value: "standard", label: "Standard" },
              { value: "glass", label: "Glass" },
            ]}
          />
        </View>
      </Section>

      <Section title="Chats list">
        <ToggleRow
          title="One line per chat"
          subtitle="More chats fit on screen. Chats that need you still say why."
          value={prefs.compactList}
          onChange={(value) => setPref("compactList", value)}
        />
      </Section>
    </>
  );
}

/** A small picture of a theme: its ground, an island with two lines of text, and its accent. */
function ThemeTile({
  choice,
  night,
  selected,
  onPress,
}: {
  choice: ThemeName | "system";
  night: DarkThemeName;
  selected: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  const name = choice === "system" ? "System" : THEME_NAMES[choice];
  return (
    <Tappable
      accessibilityRole="radio"
      accessibilityState={{ checked: selected }}
      accessibilityLabel={`${name}, ${THEME_HINTS[choice]}`}
      onPress={onPress}
      focusRadius={radius.island}
      style={local.tile}
    >
      <View
        style={[
          local.preview,
          {
            borderColor: selected ? palette.accent : palette.border,
            borderWidth: selected ? 2 : StyleSheet.hairlineWidth,
          },
        ]}
      >
        {choice === "system" ? (
          <View style={local.split}>
            <Miniature theme={PALETTES.light} />
            <Miniature theme={PALETTES[night]} />
          </View>
        ) : (
          <Miniature theme={PALETTES[choice]} />
        )}
      </View>
      <View style={local.tileLabel}>
        <Text style={[local.tileName, { color: palette.text }]} numberOfLines={1}>
          {name}
        </Text>
        {selected ? <Icon name="check" size={14} color={palette.accent} strokeWidth={2.5} /> : null}
      </View>
      <Text style={[local.tileHint, { color: palette.muted }]} numberOfLines={1}>
        {THEME_HINTS[choice]}
      </Text>
    </Tappable>
  );
}

function Miniature({ theme }: { theme: Palette }) {
  return (
    <View style={[local.mini, { backgroundColor: theme.canvas }]}>
      <View style={[local.miniCard, { backgroundColor: theme.attention, borderColor: theme.border }]}>
        <View style={[local.miniLine, { backgroundColor: theme.text, width: "70%" }]} />
        <View style={[local.miniLine, { backgroundColor: theme.muted, width: "45%", opacity: 0.6 }]} />
      </View>
      <View style={local.miniFoot}>
        <View style={[local.miniDot, { backgroundColor: theme.accent }]} />
        <View style={[local.miniPill, { backgroundColor: theme.primary }]} />
      </View>
    </View>
  );
}

const SAMPLE = "Fixed the double submit. The form now listens to `onSubmit` only, and **one** request goes out.";

function ChatPage() {
  const palette = usePalette();
  const providers = useLinkPart((link) => link.projection?.providers);
  const { prefs, setPref } = usePrefs();
  const lastProvider = providers?.find((entry) => entry.provider === prefs.newChat.provider);
  const lastModel = lastProvider
    ? lastProvider.status === "found"
      ? (lastProvider.models?.find((model) => model.id === prefs.newChat.model)?.label ??
        `${lastProvider.displayName} default`)
      : lastProvider.displayName
    : undefined;
  return (
    <>
      <Section title="Text size">
        <View style={local.control}>
          <View style={[local.sample, { backgroundColor: palette.well }]}>
            <Markdown text={SAMPLE} size={CHAT_TEXT[prefs.chatText]} />
          </View>
          <Segmented<Prefs["chatText"]>
            label="Chat text size"
            value={prefs.chatText}
            onChange={(value) => setPref("chatText", value)}
            options={[
              { value: "small", label: "Small" },
              { value: "default", label: "Default" },
              { value: "large", label: "Large" },
              { value: "larger", label: "Larger" },
            ]}
          />
        </View>
      </Section>

      <Section title="While an agent works">
        <View style={local.control}>
          <Text style={[local.hint, { color: palette.muted }]}>
            {prefs.whileWorking === "steer"
              ? "Send stops the turn and your message goes now. Queue is next to it."
              : "Send waits for the turn to end. Steer is next to it."}
          </Text>
          <Segmented<Prefs["whileWorking"]>
            label="While an agent works, Send"
            value={prefs.whileWorking}
            onChange={(value) => setPref("whileWorking", value)}
            options={[
              { value: "queue", label: "Queue" },
              { value: "steer", label: "Steer" },
            ]}
          />
        </View>
      </Section>

      <Section title="Tool steps">
        <View style={local.control}>
          <Text style={[local.hint, { color: palette.muted }]}>
            {prefs.steps === "open"
              ? "Each turn lists the commands and edits it ran."
              : "Each turn's commands and edits fold into one line. Tap it to list them."}
          </Text>
          <Segmented<Prefs["steps"]>
            label="Tool steps"
            value={prefs.steps}
            onChange={(value) => setPref("steps", value)}
            options={[
              { value: "folded", label: "Folded" },
              { value: "open", label: "Listed" },
            ]}
          />
        </View>
      </Section>

      <Section title="New chats" footer="A new chat starts with the model you picked last. Change it there any time.">
        <Row
          leading={<Icon name="cpu" size={20} color={palette.text} />}
          title="Model"
          subtitle={lastModel ?? "The first agent's default"}
          {...(prefs.newChat.provider
            ? {
                trailing: (
                  <Button
                    label="Reset"
                    variant="quiet"
                    onPress={() => setPref("newChat", { permissionMode: prefs.newChat.permissionMode })}
                  />
                ),
              }
            : {})}
        />
        <View style={local.control}>
          <Text style={[local.hint, { color: palette.muted }]}>Permissions a new chat starts with</Text>
          <Segmented<NewChatPrefs["permissionMode"]>
            label="Permissions a new chat starts with"
            value={prefs.newChat.permissionMode}
            onChange={(permissionMode) => setPref("newChat", { ...prefs.newChat, permissionMode })}
            options={PERMISSIONS.map((option) => ({ value: option.mode, label: option.label }))}
          />
        </View>
      </Section>
    </>
  );
}

function NotificationsPage() {
  const palette = usePalette();
  const desktopName = useLinkPart((link) => link.pairing.desktopName);
  const [access, ask] = useNotificationAccess();
  const { prefs, setPref } = usePrefs();
  return (
    <>
      <Section
        title="Agent alerts"
        footer={`Alerts arrive from ${desktopName} while connected, or by push on supported builds.`}
      >
        <Row
          leading={<Icon name="bell" size={20} color={palette.text} />}
          title="Agent alerts"
          subtitle={alertsSubtitle(access)}
          trailing={
            access ? (
              <StatusText label={access === "on" ? "On" : "Off"} tone={access === "on" ? "green" : "neutral"} />
            ) : undefined
          }
          chevron
          accessibilityLabel={`Agent alerts, ${access === "on" ? "on" : "off"}`}
          accessibilityHint={
            access === "off" ? "Asks to allow notifications" : "Opens the system settings for this app"
          }
          onPress={() => (access === "off" ? void ask() : openSystemSettings())}
        />
      </Section>
      <NotificationPrivacy />
      <Section
        title="Tell me when"
        footer="Also used while the app is closed. Chats on other computers and sandboxes alert too, when the desktop shares them with this phone."
      >
        <ToggleRow
          title="It needs me"
          subtitle="Approvals and questions"
          value={prefs.alerts.needsYou}
          onChange={(needsYou) => setPref("alerts", { ...prefs.alerts, needsYou })}
        />
        <ToggleRow
          title="It finishes"
          subtitle="A turn ends with a reply"
          value={prefs.alerts.finished}
          onChange={(finished) => setPref("alerts", { ...prefs.alerts, finished })}
        />
        <ToggleRow
          title="It fails or stops"
          subtitle="An error, or a stop you did not make here"
          value={prefs.alerts.failed}
          onChange={(failed) => setPref("alerts", { ...prefs.alerts, failed })}
        />
      </Section>
    </>
  );
}

function alertsSubtitle(access: NotificationAccess | undefined): string | undefined {
  switch (access) {
    case "on":
      return "When an agent needs you or is done";
    case "off":
      return "Turn on to hear when an agent needs you";
    case "blocked":
      return "Turned off in the system settings";
    case undefined:
      return undefined;
  }
}

function ProvidersPage() {
  const palette = usePalette();
  const desktopName = useLinkPart((link) => link.pairing.desktopName);
  const loaded = useLinkPart((link) => link.projection !== undefined);
  const providers = useLinkPart((link) => link.projection?.providers) ?? [];
  return (
    <Section title={`On ${desktopName}`} footer="Agents found on the desktop. Install or sign in to them there.">
      {providers.length === 0 ? (
        <Row title={loaded ? "No agents found" : "Waiting for the desktop"} tone="muted" />
      ) : (
        providers.map((provider) => (
          <Row
            key={provider.provider}
            leading={<ProviderMark provider={provider.provider} size={20} color={palette.text} />}
            title={provider.displayName}
            subtitle={
              provider.status === "found"
                ? provider.models?.length
                  ? `${provider.models.length} ${provider.models.length === 1 ? "model" : "models"}`
                  : "Ready"
                : provider.reason
            }
            trailing={
              <StatusText
                label={provider.status === "found" ? "Installed" : "Not found"}
                tone={provider.status === "found" ? "green" : "neutral"}
              />
            }
          />
        ))
      )}
    </Section>
  );
}

function DesktopPage({ onForget }: { onForget: (notice?: string) => Promise<void> }) {
  const lock = useAppLock();
  const link = useLink();
  const palette = usePalette();
  const [forgetting, setForgetting] = useState(false);
  const pairing = useLinkPart((current) => current.pairing);
  const stateKind = useLinkPart((current) => current.state.kind);
  const routeKind = useLinkPart((current) => current.route);
  const address = `${pairing.lastHost ?? pairing.hosts[0] ?? ""}:${pairing.port}`;
  const route = routeBadge(stateKind, routeKind);
  const online = stateKind === "online";

  const forget = async () => {
    setForgetting(true);
    link.pause();
    // The demo desktop has no address to reach, so it forgets the phone at once.
    const reached = await unpairFromDesktop(pairing, {
      random,
      createSocket,
      ...(demoMode ? { unpair: async () => {} } : {}),
    });
    if (reached) {
      await onForget();
      return;
    }
    Alert.alert(
      `${pairing.desktopName} could not be reached`,
      "Forget it on this phone anyway? The desktop keeps listing this phone until you revoke it in Phone access.",
      [
        {
          text: "Keep pairing",
          style: "cancel",
          onPress: () => {
            setForgetting(false);
            link.start();
          },
        },
        { text: "Forget anyway", style: "destructive", onPress: () => void onForget() },
      ],
    );
  };

  const confirmForget = () => {
    Alert.alert(
      `Forget ${pairing.desktopName}?`,
      "This phone stops connecting, and the desktop removes it from its paired phones. Pairing again needs a new code.",
      [
        { text: "Keep pairing", style: "cancel" },
        { text: "Forget", style: "destructive", onPress: () => void forget() },
      ],
    );
  };

  return (
    <>
      <Section title="Desktop" footer="Each time the phone connects, it learns the desktop's current addresses.">
        <Value label="Name" value={pairing.desktopName} />
        <Value label="Status" trailing={<ConnectionStatus online={online} />} />
        {online ? null : (
          <Row
            leading={<Icon name="reload" size={20} color={palette.text} />}
            title="Reconnect now"
            subtitle="Tries the desktop's addresses again instead of waiting"
            onPress={() => link.retryNow()}
          />
        )}
        {route ? <Value label="Connected by" value={route} /> : null}
        <Value label="Address" value={address} monospace />
        <Value label="Paired on" value={new Date(pairing.pairedAt).toLocaleDateString()} />
      </Section>

      <Section title="This phone" footer="The desktop lists this phone by this name under Phone access.">
        <Row
          leading={<Icon name="smartphone" size={20} color={palette.text} />}
          title={pairing.deviceName}
          subtitle="Paired phone"
        />
      </Section>

      <Section title="App lock" footer={lock.error ?? "ZLI Remote locks when you switch apps or lock your phone."}>
        <ToggleRow
          title="Require biometrics"
          subtitle={lock.busy ? "Checking your identity…" : "Use your face or fingerprint to open ZLI Remote."}
          value={lock.status === "open"}
          disabled={lock.busy}
          onChange={lock.confirm}
        />
      </Section>

      <Section footer="Removes the pairing from this phone and asks the desktop to forget the phone too.">
        <Row
          title={forgetting ? "Forgetting…" : `Forget ${pairing.desktopName}`}
          tone="danger"
          disabled={forgetting}
          accessibilityLabel={`Forget ${pairing.desktopName}`}
          onPress={confirmForget}
        />
      </Section>
    </>
  );
}

/** Its own component, because the label counts down every second while the desktop is out of reach. */
function ConnectionStatus({ online }: { online: boolean }) {
  return <StatusText label={useConnectionLabel()} tone={online ? "green" : "neutral"} />;
}

/** Sentence starts for a note about the person, so a first note is one tap away. */
const ABOUT_STARTERS = ["Call me ", "I work in ", "My time zone is ", "I prefer ", "Never "];

/** How new teams run when the desktop has not been told: the runtime's own defaults. */
const TEAM_DEFAULTS = { autoStart: false, maxParallel: 3, reviewRounds: 1 };

/**
 * The buddy team, as the desktop's team settings: pause all, how Auto picks models, how new teams run, and what
 * every buddy knows about the person.
 */
function BuddiesPage() {
  const link = useLink();
  const palette = usePalette();
  const [error, setError] = useState<string>();
  const settings = useLinkPart((current) => current.projection?.buddySettings);
  const paused = settings?.paused ?? false;
  const quality = settings?.quality ?? "balanced";
  const team = settings?.team ?? TEAM_DEFAULTS;
  const online = useLinkPart((current) => current.state.kind === "online");
  const run = useCallback<RunCommand>(
    async (command, fallback) => {
      setError(undefined);
      const outcome = await sendCommand(link, command, fallback);
      if (!outcome.ok) setError(outcome.error);
      return outcome.ok;
    },
    [link],
  );
  const saveTeam = (change: Partial<typeof TEAM_DEFAULTS>) =>
    void run({ type: "buddies.team", team: { ...team, ...change } }, "The change was not saved.");

  return (
    <>
      {error ? <Notice tone="error" message={error} /> : null}
      <Section title="Work">
        <ToggleRow
          title="Pause all buddies"
          subtitle="No new job starts and no routine fires. Jobs already running keep going."
          value={paused}
          disabled={!online || !settings}
          onChange={(value) =>
            void run({ type: value ? "buddies.pause" : "buddies.resume" }, "The team could not be paused.")
          }
        />
      </Section>

      <Section
        title="How Auto picks models"
        footer="Buddies set to Auto use this. A buddy can pick its own in its settings."
      >
        <View style={local.control}>
          <Segmented<BuddyQuality>
            label="How Auto picks models"
            value={quality}
            onChange={(value) => void run({ type: "buddies.quality", quality: value }, "The change was not saved.")}
            options={QUALITY_LEVELS.map((level) => ({ value: level.value, label: level.label }))}
          />
          <Text style={[local.hint, { color: palette.muted }]}>
            {QUALITY_LEVELS.find((level) => level.value === quality)?.description}
          </Text>
        </View>
      </Section>

      <Section
        title="Team work"
        footer="How a team runs when the Primary splits a goal into tasks for several buddies."
      >
        <View style={local.control}>
          <Text style={[local.toggleTitle, { color: palette.text }]}>New plans</Text>
          <Segmented<"review" | "auto">
            label="New plans"
            value={team.autoStart ? "auto" : "review"}
            onChange={(value) => saveTeam({ autoStart: value === "auto" })}
            options={[
              { value: "review", label: "Check first" },
              { value: "auto", label: "Start at once" },
            ]}
          />
          <Text style={[local.hint, { color: palette.muted }]}>
            {team.autoStart
              ? "The plan starts as soon as the lead writes it."
              : "You check the lead's plan and press Go before any work starts."}
          </Text>
        </View>
        <Stepper
          title="Jobs at once"
          subtitle="How many of one team's tasks run at the same time"
          value={team.maxParallel}
          min={1}
          max={6}
          disabled={!online}
          onChange={(maxParallel) => saveTeam({ maxParallel })}
        />
        <Stepper
          title="Review rounds"
          subtitle={
            team.reviewRounds === 0
              ? "Tasks merge without a review"
              : "Another buddy reviews each task, up to this many times"
          }
          value={team.reviewRounds}
          min={0}
          max={5}
          zeroLabel="None"
          disabled={!online}
          onChange={(reviewRounds) => saveTeam({ reviewRounds })}
        />
      </Section>

      <AboutYou about={settings?.aboutMe ?? NO_NOTES} online={online} run={run} />
    </>
  );
}

type AboutEntry = NonNullable<BuddySettings["aboutMe"]>[number];
type RunCommand = (command: Record<string, unknown> & { type: string }, fallback: string) => Promise<boolean>;

const NO_NOTES: readonly AboutEntry[] = [];

/** What every buddy knows about the person, and the field that adds to it. */
function AboutYou({ about, online, run }: { about: readonly AboutEntry[]; online: boolean; run: RunCommand }) {
  const palette = usePalette();
  const [note, setNote] = useState("");
  // A note outlives a saved key, so there is nothing to save it for.
  const pastedSecrets = usePastedSecrets({ draft: note, setDraft: setNote, projectId: undefined, online: false });
  const [focused, setFocused] = useState(false);
  const [saving, setSaving] = useState(false);
  const team = useLinkPart((current) => current.projection?.buddies);
  const buddies = useMemo(() => new Map((team ?? []).map((buddy) => [buddy.buddyId, buddy])), [team]);
  const add = async () => {
    const text = note.trim();
    if (!text) return;
    setSaving(true);
    const ok = await run({ type: "buddies.about.add", note: { noteId: newId(), text } }, "The note was not kept.");
    setSaving(false);
    if (ok) setNote("");
  };
  const canAdd = online && note.trim().length > 0 && !saving;

  return (
    <>
      <Section title="About you" footer="Every buddy reads these before a chat or a job.">
        {about.map((entry) => (
          <AboutNote
            key={entry.noteId}
            entry={entry}
            by={entry.by ? buddies.get(entry.by) : undefined}
            online={online}
            run={run}
          />
        ))}
        {pastedSecrets.notice}
        <View style={[local.aboutInput, focused ? { backgroundColor: palette.raised } : null]}>
          <View style={[local.aboutMark, { backgroundColor: palette.well }]}>
            <Icon name="plus" size={15} color={palette.muted} />
          </View>
          <TextInput
            accessibilityLabel="Something about you"
            value={note}
            onChangeText={pastedSecrets.onChangeText}
            editable={!pastedSecrets.holding}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onSubmitEditing={() => void add()}
            placeholder={about.length === 0 ? "Tell your buddies something about you" : "Add something about you"}
            placeholderTextColor={palette.dim}
            selectionColor={palette.accent}
            cursorColor={palette.accent}
            maxLength={300}
            returnKeyType="done"
            blurOnSubmit
            style={[local.aboutField, { color: palette.text }]}
          />
          {note.trim() ? (
            <IconButton
              icon="arrowUp"
              label="Add"
              variant="primary"
              busy={saving}
              disabled={!canAdd}
              onPress={() => void add()}
            />
          ) : null}
        </View>
      </Section>
      {note.trim() ? null : (
        <View style={local.starters}>
          {ABOUT_STARTERS.map((starter) => (
            <Tappable
              key={starter}
              accessibilityRole="button"
              accessibilityLabel={`Start with: ${starter.trim()}`}
              onPress={() => setNote(starter)}
              focusRadius={radius.round}
              style={({ pressed }) => [
                local.starter,
                { backgroundColor: pressed ? palette.raised : palette.surface, borderColor: palette.border },
              ]}
            >
              <Text style={[local.starterText, { color: palette.muted }]}>{`${starter.trim()}…`}</Text>
            </Tappable>
          ))}
        </View>
      )}
    </>
  );
}

/** Memoized: a buddy's body is over a hundred shapes, and typing a note would draw every row's again. */
const AboutNote = memo(function AboutNote({
  entry,
  by,
  online,
  run,
}: {
  entry: AboutEntry;
  by: BuddyProjection | undefined;
  online: boolean;
  run: RunCommand;
}) {
  const palette = usePalette();
  // The bodies come right after the page's first draw, in a space of their size, so they do not hold up opening it.
  const drawn = useDeferredValue(true, false);
  return (
    <View style={local.aboutRow}>
      <View style={[local.aboutMark, { backgroundColor: palette.well }]}>
        {by ? (
          drawn ? (
            <BuddyFace buddy={by} size={22} body />
          ) : null
        ) : (
          <Icon name="user" size={15} color={palette.muted} />
        )}
      </View>
      <View style={local.toggleText}>
        <Text style={[local.aboutText, { color: palette.text }]}>{entry.text}</Text>
        <Text style={[local.aboutBy, { color: palette.dim }]}>
          {by ? `Learned by ${by.name}` : entry.by ? "Learned by a buddy" : "Written by you"}
        </Text>
      </View>
      <IconButton
        icon="x"
        label={`Forget: ${entry.text}`}
        variant="plain"
        disabled={!online}
        onPress={() => void run({ type: "buddies.about.remove", noteId: entry.noteId }, "The note was not removed.")}
      />
    </View>
  );
});

/** A number picked with - and +, shown between them, for small counts like jobs at once. */
function Stepper({
  title,
  subtitle,
  value,
  min,
  max,
  zeroLabel,
  disabled,
  onChange,
}: {
  title: string;
  subtitle: string;
  value: number;
  min: number;
  max: number;
  zeroLabel?: string;
  disabled: boolean;
  onChange: (value: number) => void;
}) {
  const palette = usePalette();
  return (
    <View
      style={local.toggle}
      accessible
      accessibilityRole="adjustable"
      accessibilityLabel={`${title}, ${value}`}
      accessibilityActions={[{ name: "increment" }, { name: "decrement" }]}
      onAccessibilityAction={(event) => {
        if (event.nativeEvent.actionName === "increment" && value < max) onChange(value + 1);
        if (event.nativeEvent.actionName === "decrement" && value > min) onChange(value - 1);
      }}
    >
      <View style={local.toggleText}>
        <Text style={[local.toggleTitle, { color: palette.text }]}>{title}</Text>
        <Text style={[local.hint, { color: palette.muted }]}>{subtitle}</Text>
      </View>
      <View style={[local.stepper, { backgroundColor: palette.well }]}>
        <IconButton
          icon="minus"
          label={`Fewer ${title.toLowerCase()}`}
          variant="plain"
          disabled={disabled || value <= min}
          onPress={() => onChange(value - 1)}
        />
        <Text style={[local.stepValue, { color: palette.text }]}>
          {value === 0 && zeroLabel ? zeroLabel : String(value)}
        </Text>
        <IconButton
          icon="plus"
          label={`More ${title.toLowerCase()}`}
          variant="plain"
          disabled={disabled || value >= max}
          onPress={() => onChange(value + 1)}
        />
      </View>
    </View>
  );
}

/** What this app is and which build it is. */
function AboutPage() {
  const palette = usePalette();
  const desktopName = useLinkPart((link) => link.pairing.desktopName);
  const version = Constants.expoConfig?.version ?? "unknown";
  return (
    <>
      <View style={local.aboutHero}>
        <Text style={[local.aboutName, { color: palette.text }]}>ZLI Remote</Text>
        <Text style={[local.hint, { color: palette.muted }]}>
          {`The phone side of ZLI. Agents and buddies run on ${desktopName}; this follows and steers them.`}
        </Text>
      </View>
      <Section>
        <Value label="Version" value={version} monospace />
        <Value label="Build" value={demoMode ? "Demo desktop" : "Paired desktop"} />
      </Section>
      <UpdateSection />
    </>
  );
}

function UpdateSection() {
  const { enabled, state, updateNow } = useUpdateStatus();
  const { title, detail, button } = updateView(state, enabled);
  return (
    <Section
      footer={
        enabled
          ? "New versions also download by themselves and start the next time you leave the app. A few need a new install."
          : undefined
      }
    >
      <View accessibilityLiveRegion="polite">
        <Row
          title={title}
          subtitle={detail}
          trailing={
            button ? (
              <Button
                label={button}
                variant={state === "ready" ? "primary" : "secondary"}
                busy={state === "checking" || state === "restarting"}
                onPress={updateNow}
              />
            ) : undefined
          }
        />
      </View>
    </Section>
  );
}

export function ToggleRow({
  title,
  subtitle,
  value,
  onChange,
  disabled = false,
}: {
  title: string;
  subtitle: string;
  value: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="switch"
      accessibilityLabel={`${title}, ${subtitle}`}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      focusRadius={0}
      style={({ pressed }) => [local.toggle, pressed ? { backgroundColor: palette.raised } : null]}
    >
      <View style={local.toggleText}>
        <Text style={[local.toggleTitle, { color: palette.text }]}>{title}</Text>
        <Text style={[local.hint, { color: palette.muted }]}>{subtitle}</Text>
      </View>
      <Toggle label={title} value={value} disabled={disabled} onChange={onChange} />
    </Tappable>
  );
}

function Value({
  label,
  value,
  trailing,
  monospace = false,
}: {
  label: string;
  value?: string;
  trailing?: ReactNode;
  monospace?: boolean;
}) {
  const palette = usePalette();
  return (
    <View style={local.value} accessible accessibilityLabel={value ? `${label}, ${value}` : label}>
      <Text style={[local.valueLabel, { color: palette.text }]}>{label}</Text>
      {trailing ??
        (value ? (
          <Text
            selectable
            style={[local.valueText, { color: palette.muted }, monospace ? local.mono : null]}
            numberOfLines={1}
          >
            {value}
          </Text>
        ) : null)}
    </View>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xl },
  group: { gap: space.sm },
  groupTitle: { ...type.meta, fontWeight: "600" },
  footer: { ...type.meta },
  tiles: { flexDirection: "row", flexWrap: "wrap", gap: space.md },
  tile: { flexBasis: "30%", flexGrow: 1, maxWidth: "48%", gap: 2 },
  preview: { borderRadius: radius.island, overflow: "hidden", height: 92 },
  split: { flex: 1, flexDirection: "row" },
  mini: { flex: 1, padding: space.sm, gap: space.sm, justifyContent: "space-between" },
  miniCard: { borderRadius: 6, borderWidth: StyleSheet.hairlineWidth, padding: 6, gap: 4 },
  miniLine: { height: 4, borderRadius: 2 },
  miniFoot: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  miniDot: { width: 8, height: 8, borderRadius: 4 },
  miniPill: { width: 22, height: 9, borderRadius: 5 },
  tileLabel: { flexDirection: "row", alignItems: "center", gap: space.xs, marginTop: space.xs },
  tileName: { ...type.footnote, fontWeight: "600" },
  tileHint: { ...type.caption },
  control: { paddingHorizontal: GUTTER, paddingVertical: space.sm, gap: space.md },
  sample: { borderRadius: radius.md, padding: space.md },
  hint: { ...type.meta },
  toggle: { flexDirection: "row", alignItems: "center", gap: space.md, padding: space.lg, minHeight: TAP + space.md },
  toggleText: { flex: 1, gap: 2 },
  toggleTitle: { ...type.body, fontWeight: "500" },
  value: {
    minHeight: 52,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.md,
    paddingHorizontal: space.lg,
  },
  valueLabel: { ...type.body },
  valueText: { ...type.body, flexShrink: 1, textAlign: "right" },
  mono: { fontFamily: mono, ...type.meta },
  aboutRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingLeft: space.lg,
    paddingRight: space.xs,
    paddingVertical: space.sm,
    minHeight: 56,
  },
  aboutMark: { width: 30, height: 30, borderRadius: 15, alignItems: "center", justifyContent: "center" },
  aboutBy: { ...type.caption },
  aboutInput: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingLeft: space.lg,
    paddingRight: space.xs,
    minHeight: 56,
  },
  aboutField: { flex: 1, minHeight: TAP, ...type.body },
  starters: { flexDirection: "row", flexWrap: "wrap", gap: space.sm, marginTop: -space.sm },
  starter: {
    minHeight: 34,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  starterText: { ...type.footnote },
  stepper: { flexDirection: "row", alignItems: "center", borderRadius: radius.round },
  stepValue: { ...type.body, fontWeight: "600", minWidth: 40, textAlign: "center", fontVariant: ["tabular-nums"] },
  aboutText: { ...type.body },
  addRow: { flexDirection: "row", alignItems: "flex-start", gap: space.sm },
  grow: { flex: 1 },
  aboutHero: { gap: space.xs },
  aboutName: { ...type.title, fontWeight: "600" },
});
