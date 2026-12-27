import { PAIRING_CODE_PREFIX } from "@zli-v2/remote-protocol";
import { type BarcodeScanningResult, CameraView, useCameraPermissions } from "expo-camera";
import * as Clipboard from "expo-clipboard";
import { type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import {
  Animated,
  AppState,
  BackHandler,
  Easing,
  Keyboard,
  Linking,
  ScrollView,
  StyleSheet,
  Text,
  useWindowDimensions,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import {
  PairError,
  pairingCodeFromLink,
  pairingPrivacyNote,
  pairWithDesktop,
  previewPairingCode,
  waitingMessage,
} from "../lib/pairing.js";
import type { StoredPairing } from "../lib/pairingRecord.js";
import { createSocket, defaultDeviceName, random } from "../platform.js";
import { mono, radius, space, TAP, type, usePalette } from "../theme.js";
import { AboveKeyboard, Button, Card, Field, IconButton, Notice, Section, useReducedMotion } from "../ui/components.js";
import { Icon, type IconName } from "../ui/Icon.js";
import { PairArt, ViewfinderCorners } from "../ui/PairArt.js";
import { ZliLogo } from "../ui/ZliLogo.js";

type Entry = "scan" | "paste";
type Step = { kind: "start" } | { kind: Entry } | { kind: "confirm"; code: string; desktopName: string; from?: Entry };

const STEP_NUMBER = { start: 1, scan: 2, paste: 2, confirm: 3 } as const;

/** What to press on the desktop. The labels in `name` match the desktop's Phone access settings. */
const DESKTOP_STEPS = [
  { verb: "Open", name: "Settings > Phone access" },
  { verb: "Turn on", name: "Allow phones on this network" },
  { verb: "Choose", name: "Pair a new phone" },
] as const;

/** Screens shorter than this, after counting larger system text, get tighter spacing so a step still fits. */
const COMPACT_HEIGHT = 660;

const FINDER = 208;
/** Wider than any screen, so the shade's border covers the whole camera view around the frame. */
const SHADE = 1500;

const ART_RATIO = 320 / 196;
/** Under this height the picture is too small to read, so the space stays empty. */
const ART_MIN_HEIGHT = 90;

export function PairScreen({
  notice,
  onPaired,
}: {
  /** Why the phone is back on this screen, such as the desktop removing it. */
  notice?: string | undefined;
  onPaired: (pairing: StoredPairing) => Promise<void>;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const keyboardOpen = useKeyboardOpen();
  const screen = useWindowDimensions();
  const compact = screen.height / screen.fontScale < COMPACT_HEIGHT;
  // On a short screen the keyboard leaves room for the field being typed in and the button, and nothing else.
  const typing = compact && keyboardOpen;
  const [step, setStep] = useState<Step>({ kind: "start" });
  const [permission, requestPermission, refreshPermission] = useCameraPermissions();
  const [scanHint, setScanHint] = useState<string>();
  const [pasted, setPasted] = useState("");
  const [pasteError, setPasteError] = useState<string>();
  const [deviceName, setDeviceName] = useState(defaultDeviceName);
  const [busy, setBusy] = useState(false);
  // The code the desktop shows next to Allow, while it holds a relay pairing for the person there.
  const [approval, setApproval] = useState<string>();
  const [error, setError] = useState<string>();
  const pairing = useRef(false);

  const go = useCallback((next: Step) => {
    Keyboard.dismiss();
    setScanHint(undefined);
    setPasteError(undefined);
    setError(undefined);
    setStep(next);
  }, []);

  /** Moves on to confirming when the code works. Otherwise returns what is wrong with it. */
  const take = useCallback(
    (code: string, from?: Entry): string | undefined => {
      const preview = previewPairingCode(code, Date.now());
      if ("error" in preview) return preview.error;
      setPasted("");
      go({ kind: "confirm", code, desktopName: preview.desktopName, ...(from ? { from } : {}) });
      return undefined;
    },
    [go],
  );

  // A pairing code is itself a zli-remote: link, so scanning it with the phone's camera app opens here.
  useEffect(() => {
    const open = (url: string | null | undefined) => {
      const linked = url ? pairingCodeFromLink(url) : undefined;
      if (!linked || pairing.current) return;
      const problem = take(linked);
      if (!problem) return;
      go({ kind: "paste" });
      setPasted(linked);
      setPasteError(problem);
    };
    void Linking.getInitialURL().then(open, () => {});
    const subscription = Linking.addEventListener("url", ({ url }) => open(url));
    return () => subscription.remove();
  }, [take, go]);

  // Camera access can be turned on in the system's settings while this screen waits.
  useEffect(() => {
    if (step.kind !== "scan") return;
    const subscription = AppState.addEventListener("change", (state) => {
      if (state === "active") void refreshPermission().catch(() => {});
    });
    return () => subscription.remove();
  }, [step.kind, refreshPermission]);

  const back = useCallback(() => {
    if (pairing.current) return;
    go(step.kind === "confirm" && step.from ? { kind: step.from } : { kind: "start" });
  }, [step, go]);

  useEffect(() => {
    if (step.kind === "start") return;
    const subscription = BackHandler.addEventListener("hardwareBackPress", () => {
      back();
      return true;
    });
    return () => subscription.remove();
  }, [step.kind, back]);

  const startScan = () => {
    go({ kind: "scan" });
    if (!permission?.granted && permission?.canAskAgain !== false) void requestPermission().catch(() => {});
  };

  const onScanned = ({ data }: BarcodeScanningResult) => {
    if (step.kind !== "scan") return;
    setScanHint(
      data.replace(/\s+/gu, "").startsWith(PAIRING_CODE_PREFIX)
        ? take(data, "scan")
        : "That is not a ZLI pairing code. Scan the one in Phone access on your desktop.",
    );
  };

  const onPasted = (text: string) => {
    setPasted(text);
    setPasteError(text.trim() ? take(text, "paste") : undefined);
  };

  const pasteFromClipboard = async () => {
    const text = await Clipboard.getStringAsync().catch(() => "");
    if (text.trim()) onPasted(text);
    else setPasteError("There is no text to paste. Copy the code on this phone first.");
  };

  const pair = async () => {
    if (step.kind !== "confirm" || pairing.current) return;
    Keyboard.dismiss();
    pairing.current = true;
    setBusy(true);
    setApproval(undefined);
    setError(undefined);
    try {
      await onPaired(
        await pairWithDesktop(
          step.code,
          deviceName,
          { random, createSocket, now: Date.now },
          { onWaiting: setApproval },
        ),
      );
    } catch (cause) {
      setError(
        cause instanceof PairError
          ? cause.message
          : "Pairing did not finish. Make a new code on the desktop and try again.",
      );
      setApproval(undefined);
      setBusy(false);
      pairing.current = false;
    }
  };

  let body: ReactNode;
  let dock: ReactNode;
  switch (step.kind) {
    case "start":
      body = (
        <>
          <Heading
            title="Pair with your desktop"
            text={compact && notice ? undefined : "Follow your agents and answer their questions from this phone."}
          />
          {notice ? <Notice tone="warning" message={notice} /> : null}
          <ArtSpace />
          <Section title="In ZLI on your desktop">
            {DESKTOP_STEPS.map(({ verb, name }, index) => (
              <View
                key={name}
                style={[local.step, compact ? local.stepCompact : null]}
                accessible
                accessibilityLabel={`${index + 1}. ${verb} ${name.replace(" > ", ", then ")}`}
              >
                <View style={[local.stepNumber, { backgroundColor: palette.raised }]}>
                  <Text style={[local.stepDigit, { color: palette.muted }]}>{index + 1}</Text>
                </View>
                <Text style={[local.stepText, { color: palette.muted }]}>
                  {verb} <Text style={[local.strong, { color: palette.text }]}>{name}</Text>
                </Text>
              </View>
            ))}
          </Section>
        </>
      );
      dock = (
        <>
          <Button label="Scan pairing code" icon="scan" size="lg" variant="primary" onPress={startScan} />
          <Button label="Paste code instead" variant="quiet" onPress={() => go({ kind: "paste" })} />
        </>
      );
      break;

    case "scan":
      body = (
        <>
          <Heading title="Scan the code" text="Point the camera at the QR code on your desktop." />
          <View style={[local.camera, { backgroundColor: palette.surface, borderColor: palette.border }]}>
            {permission?.granted ? (
              <>
                <CameraView
                  style={StyleSheet.absoluteFill}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ["qr"] }}
                  onBarcodeScanned={onScanned}
                  accessibilityLabel="Camera view for scanning the pairing code"
                />
                <View style={local.finder} pointerEvents="none">
                  <View style={local.shade} />
                  <ViewfinderCorners size={FINDER} color="#ffffff" />
                </View>
              </>
            ) : permission ? (
              <View style={local.cameraOff}>
                <Icon name="camera" size={28} color={palette.dim} />
                <Text style={[local.cameraOffTitle, { color: palette.text }]}>Camera access is off</Text>
                <Text style={[local.centered, { color: palette.muted }]}>
                  {permission.canAskAgain
                    ? "ZLI Remote uses the camera only to scan the code."
                    : "Turn it on for ZLI Remote in Settings, or paste the code instead."}
                </Text>
                {permission.canAskAgain ? (
                  <Button label="Allow camera" onPress={() => void requestPermission().catch(() => {})} />
                ) : (
                  <Button label="Open Settings" onPress={() => void Linking.openSettings()} />
                )}
              </View>
            ) : null}
          </View>
          {scanHint ? <Notice tone="warning" message={scanHint} /> : null}
        </>
      );
      dock = <Button label="Paste code instead" size="lg" onPress={() => go({ kind: "paste" })} />;
      break;

    case "paste":
      body = (
        <>
          {typing ? null : (
            <Heading
              title="Paste the code"
              text="On the desktop, choose Copy code under the QR code, then send it to this phone."
            />
          )}
          <Field
            accessibilityLabel="Pairing code"
            error={pasteError}
            hint="A code works once, for five minutes."
            value={pasted}
            onChangeText={onPasted}
            placeholder={PAIRING_CODE_PREFIX}
            autoCapitalize="none"
            autoCorrect={false}
            spellCheck={false}
            multiline
            monospace
            style={[local.codeInput, typing ? local.codeInputTyping : null]}
          />
        </>
      );
      dock = (
        <>
          <Button
            label="Paste from clipboard"
            icon="copy"
            size="lg"
            variant="primary"
            onPress={() => void pasteFromClipboard()}
          />
          {keyboardOpen ? null : <Button label="Scan instead" variant="quiet" onPress={startScan} />}
        </>
      );
      break;

    case "confirm":
      body = (
        <>
          {typing ? null : (
            <Heading title={`Pair with ${step.desktopName}?`} text="Check that this is the desktop in front of you." />
          )}
          {keyboardOpen || compact ? null : (
            <View
              style={local.link}
              accessible
              accessibilityLabel={`${deviceName.trim() || "This phone"} pairs with ${step.desktopName}`}
            >
              <LinkEnd icon="monitor" name={step.desktopName} />
              <View style={local.dots}>
                {[0, 1, 2, 3].map((dot) => (
                  <View key={dot} style={[local.dot, { backgroundColor: palette.dim }]} />
                ))}
              </View>
              <LinkEnd icon="smartphone" name={deviceName.trim() || "This phone"} />
            </View>
          )}
          {approval ? (
            <Card>
              <View accessible accessibilityLiveRegion="polite" accessibilityLabel={waitingMessage(approval)}>
                <Text style={[local.centered, { color: palette.muted }]}>
                  Choose Allow on your desktop if it shows this code
                </Text>
                <Text style={[local.approval, { color: palette.text }]}>
                  {`${approval.slice(0, 3)} ${approval.slice(3)}`}
                </Text>
              </View>
            </Card>
          ) : (
            <Field
              label="Name for this phone"
              hint="The desktop lists paired phones by this name."
              value={deviceName}
              onChangeText={setDeviceName}
              editable={!busy}
              maxLength={60}
              autoCorrect={false}
              returnKeyType="done"
            />
          )}
          {error && !typing ? <Notice tone="error" message={error} /> : null}
          {keyboardOpen || error ? null : (
            <View style={local.privacy}>
              <Icon name="shieldCheck" size={16} color={palette.muted} />
              <Text style={[local.privacyText, { color: palette.muted }]}>
                {pairingPrivacyNote(step.code, Date.now())}
              </Text>
            </View>
          )}
        </>
      );
      dock = (
        <>
          <Button
            label={error ? "Try again" : "Pair"}
            accessibilityLabel={error ? "Try again" : `Pair with ${step.desktopName}`}
            variant="primary"
            size="lg"
            disabled={!deviceName.trim()}
            busy={busy}
            busyLabel={approval ? "Waiting for your desktop…" : "Pairing…"}
            onPress={() => void pair()}
          />
          {error && !keyboardOpen ? (
            <Button label="Use a different code" variant="quiet" onPress={() => go({ kind: "start" })} />
          ) : null}
        </>
      );
      break;
  }

  return (
    <AboveKeyboard>
      <View style={[local.top, { paddingTop: insets.top + space.sm }]}>
        <View style={local.topSide}>
          {step.kind === "start" ? (
            <ZliLogo size={36} />
          ) : (
            <IconButton icon="arrowLeft" label="Back" variant="plain" disabled={busy} onPress={back} />
          )}
        </View>
        <Progress current={STEP_NUMBER[step.kind]} />
        <View style={local.topSide} />
      </View>
      <Enter key={step.kind}>
        {/* Every step fits as it is. This scrolls only when very large system text makes it taller than the screen. */}
        <ScrollView
          style={local.fill}
          contentContainerStyle={[local.content, compact ? local.contentCompact : null]}
          keyboardShouldPersistTaps="handled"
          bounces={false}
          overScrollMode="never"
        >
          {body}
        </ScrollView>
        <View style={[local.dock, { paddingBottom: (keyboardOpen ? 0 : insets.bottom) + space.md }]}>{dock}</View>
      </Enter>
    </AboveKeyboard>
  );
}

function Heading({ title, text }: { title: string; text?: string | undefined }) {
  const palette = usePalette();
  return (
    <View style={local.intro}>
      <Text accessibilityRole="header" style={[local.heading, { color: palette.text }]} numberOfLines={2}>
        {title}
      </Text>
      {text ? <Text style={[local.lede, { color: palette.muted }]}>{text}</Text> : null}
    </View>
  );
}

function Progress({ current }: { current: number }) {
  const palette = usePalette();
  return (
    <View
      style={local.progress}
      accessible
      accessibilityRole="progressbar"
      accessibilityLabel={`Step ${current} of 3`}
      accessibilityValue={{ min: 1, max: 3, now: current }}
    >
      {[1, 2, 3].map((number) => (
        <View
          key={number}
          style={[local.tick, { backgroundColor: number <= current ? palette.text : palette.borderStrong }]}
        />
      ))}
    </View>
  );
}

/** Gives the picture whatever height the words leave, so a short phone loses the picture and not the steps. */
function ArtSpace() {
  const [space, setSpace] = useState<{ width: number; height: number }>();
  const height = space ? Math.min(space.height, space.width / ART_RATIO, 240) : 0;
  return (
    <View
      style={local.art}
      onLayout={({ nativeEvent: { layout } }) => setSpace({ width: layout.width, height: layout.height })}
      importantForAccessibility="no-hide-descendants"
      accessibilityElementsHidden
    >
      {height >= ART_MIN_HEIGHT ? <PairArt width={height * ART_RATIO} height={height} /> : null}
    </View>
  );
}

function LinkEnd({ icon, name }: { icon: IconName; name: string }) {
  const palette = usePalette();
  return (
    <View style={local.linkEnd}>
      <View style={[local.linkTile, { backgroundColor: palette.surface, borderColor: palette.border }]}>
        <Icon name={icon} size={30} color={palette.text} />
      </View>
      <Text style={[local.linkName, { color: palette.text }]} numberOfLines={1}>
        {name}
      </Text>
    </View>
  );
}

function Enter({ children }: { children: ReactNode }) {
  const reduced = useReducedMotion();
  const shown = useRef(new Animated.Value(reduced ? 1 : 0)).current;
  useEffect(() => {
    if (reduced) {
      shown.setValue(1);
      return;
    }
    Animated.timing(shown, {
      toValue: 1,
      duration: 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [reduced, shown]);
  const translateY = shown.interpolate({ inputRange: [0, 1], outputRange: [6, 0] });
  return (
    <Animated.View style={[local.fill, { opacity: shown, transform: [{ translateY }] }]}>{children}</Animated.View>
  );
}

function useKeyboardOpen(): boolean {
  const [open, setOpen] = useState(false);
  useEffect(() => {
    const show = Keyboard.addListener("keyboardDidShow", () => setOpen(true));
    const hide = Keyboard.addListener("keyboardDidHide", () => setOpen(false));
    return () => {
      show.remove();
      hide.remove();
    };
  }, []);
  return open;
}

const local = StyleSheet.create({
  fill: { flex: 1 },
  top: { flexDirection: "row", alignItems: "center", paddingHorizontal: space.lg, paddingBottom: space.sm },
  topSide: { width: TAP, height: TAP, justifyContent: "center" },
  progress: { flex: 1, flexDirection: "row", justifyContent: "center", gap: space.xs },
  tick: { width: 24, height: 4, borderRadius: 2 },
  content: { flexGrow: 1, paddingHorizontal: space.lg, paddingTop: space.md, paddingBottom: space.sm, gap: space.lg },
  contentCompact: { paddingTop: space.xs, gap: space.md },
  intro: { gap: space.xs, paddingHorizontal: space.xs },
  heading: { ...type.largeTitle, fontWeight: "700", letterSpacing: -0.4 },
  lede: { ...type.body },
  art: { flex: 1, alignItems: "center", justifyContent: "center" },
  step: { flexDirection: "row", alignItems: "center", gap: space.md, paddingHorizontal: space.lg, paddingVertical: 11 },
  stepCompact: { paddingVertical: 7 },
  stepNumber: { width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  stepDigit: { ...type.meta, fontWeight: "600", fontVariant: ["tabular-nums"] },
  stepText: { ...type.footnote, flex: 1 },
  strong: { fontWeight: "600" },
  camera: {
    flex: 1,
    minHeight: 220,
    borderRadius: radius.composer,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
    alignItems: "center",
    justifyContent: "center",
  },
  finder: { width: FINDER, height: FINDER },
  // White corners alone disappear against a bright desktop screen.
  shade: {
    position: "absolute",
    inset: 8 - SHADE,
    borderWidth: SHADE,
    borderRadius: SHADE + 19,
    borderColor: "rgba(0, 0, 0, 0.5)",
  },
  cameraOff: { alignItems: "center", gap: space.md, padding: space.xl },
  cameraOffTitle: { ...type.headline, fontWeight: "600" },
  centered: { ...type.footnote, textAlign: "center" },
  codeInput: { height: 116, textAlignVertical: "top" },
  codeInputTyping: { height: 72 },
  link: { flexDirection: "row", justifyContent: "center", paddingVertical: space.md },
  linkEnd: { width: 116, alignItems: "center", gap: space.sm },
  linkTile: {
    width: 68,
    height: 68,
    borderRadius: radius.composer,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
  },
  linkName: { ...type.footnote, fontWeight: "600" },
  dots: { height: 68, flexDirection: "row", alignItems: "center", gap: 6 },
  dot: { width: 4, height: 4, borderRadius: 2 },
  approval: {
    fontFamily: mono,
    fontSize: 32,
    lineHeight: 42,
    letterSpacing: 2,
    textAlign: "center",
    marginTop: space.xs,
  },
  privacy: { flexDirection: "row", gap: space.sm, paddingHorizontal: space.xs },
  privacyText: { ...type.meta, flex: 1 },
  dock: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xs },
});
