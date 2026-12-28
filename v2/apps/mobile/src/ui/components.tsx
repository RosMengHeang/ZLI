import {
  Children,
  createContext,
  Fragment,
  isValidElement,
  type ReactNode,
  useContext,
  useEffect,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import {
  AccessibilityInfo,
  ActivityIndicator,
  Animated,
  Easing,
  KeyboardAvoidingView,
  Modal,
  PanResponder,
  Pressable,
  type PressableProps,
  type PressableStateCallbackType,
  type StyleProp,
  StyleSheet,
  Text,
  TextInput,
  type TextInputProps,
  type TextStyle,
  View,
  type ViewStyle,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import Svg, { Circle, Rect } from "react-native-svg";

import type { Tone } from "../lib/views.js";
import { GUTTER, mono, type Palette, radius, space, TAP, type, usePalette } from "../theme.js";
import { Icon, type IconName } from "./Icon.js";

/**
 * Pressable with a visible ring while it has keyboard focus, which React Native does not draw on
 * its own. Screen readers draw their own focus indicator.
 */
export function Tappable({
  children,
  focusRadius = radius.md,
  onFocus,
  onBlur,
  ...props
}: Omit<PressableProps, "children"> & {
  children: ReactNode | ((state: PressableStateCallbackType) => ReactNode);
  focusRadius?: number;
}) {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      {...props}
      onFocus={(event) => {
        setFocused(true);
        onFocus?.(event);
      }}
      onBlur={(event) => {
        setFocused(false);
        onBlur?.(event);
      }}
    >
      {(state) => (
        <>
          {typeof children === "function" ? children(state) : children}
          {focused ? (
            <View style={[styles.focusRing, { borderColor: palette.accent, borderRadius: focusRadius + 3 }]} />
          ) : null}
        </>
      )}
    </Pressable>
  );
}

export type ButtonVariant = "primary" | "secondary" | "danger" | "quiet";

export function Button({
  label,
  onPress,
  variant = "secondary",
  icon,
  size = "md",
  disabled = false,
  busy = false,
  busyLabel,
  accessibilityLabel,
  accessibilityHint,
  grow = false,
  raised = false,
}: {
  label: string;
  onPress: () => void;
  variant?: ButtonVariant;
  icon?: IconName;
  /** `lg` is for the one action a screen exists for, such as Pair or Start. */
  size?: "md" | "lg";
  disabled?: boolean;
  busy?: boolean;
  /** Shown instead of the label while busy, such as "Pairing…". */
  busyLabel?: string;
  /** For labels a screen reader would read badly, such as arrow glyphs. */
  accessibilityLabel?: string;
  accessibilityHint?: string;
  grow?: boolean;
  /** Sits on a `raised` card, whose color would hide a grey button. */
  raised?: boolean;
}) {
  const palette = usePalette();
  const base = buttonColors(palette, variant);
  const colors =
    raised && base.fill === palette.raised ? { ...base, fill: palette.overlay, pressed: palette.well } : base;
  const inactive = disabled || busy;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityState={{ disabled: inactive, busy }}
      {...(accessibilityHint ? { accessibilityHint } : {})}
      disabled={inactive}
      onPress={onPress}
      hitSlop={4}
      focusRadius={size === "lg" ? 26 : TAP / 2}
      style={({ pressed }) => [
        styles.button,
        size === "lg" ? styles.buttonLarge : null,
        grow ? styles.grow : null,
        { backgroundColor: pressed ? colors.pressed : colors.fill, opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {busy ? (
        <ActivityIndicator size="small" color={colors.ink} />
      ) : icon ? (
        <Icon name={icon} size={18} color={colors.ink} />
      ) : null}
      <Text style={[styles.buttonLabel, { color: colors.ink }]} numberOfLines={1}>
        {busy && busyLabel ? busyLabel : label}
      </Text>
    </Tappable>
  );
}

function buttonColors(palette: Palette, variant: ButtonVariant) {
  switch (variant) {
    case "primary":
      return { fill: palette.primary, pressed: palette.primaryPressed, ink: palette.primaryInk };
    case "danger":
      return { fill: palette.raised, pressed: palette.overlay, ink: palette.tones.red.ink };
    case "secondary":
      return { fill: palette.raised, pressed: palette.overlay, ink: palette.text };
    case "quiet":
      return { fill: "transparent", pressed: palette.raised, ink: palette.text };
  }
}

/** A round icon-only button. `label` is what a screen reader says. */
export function IconButton({
  icon,
  label,
  onPress,
  variant = "raised",
  disabled = false,
  busy = false,
  accessibilityHint,
}: {
  icon: IconName;
  label: string;
  onPress: () => void;
  /** `danger` is the red round button that stops a running agent. */
  variant?: "raised" | "plain" | "primary" | "danger";
  disabled?: boolean;
  busy?: boolean;
  accessibilityHint?: string;
}) {
  const palette = usePalette();
  const fill =
    variant === "primary"
      ? palette.primary
      : variant === "danger"
        ? palette.danger
        : variant === "raised"
          ? palette.raised
          : "transparent";
  const pressedFill =
    variant === "primary"
      ? palette.primaryPressed
      : variant === "danger"
        ? palette.dangerPressed
        : variant === "raised"
          ? palette.overlay
          : palette.raised;
  const ink = variant === "primary" ? palette.primaryInk : variant === "danger" ? palette.dangerInk : palette.text;
  const inactive = disabled || busy;
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: inactive, busy }}
      {...(accessibilityHint ? { accessibilityHint } : {})}
      disabled={inactive}
      onPress={onPress}
      hitSlop={4}
      focusRadius={TAP / 2}
      style={({ pressed }) => [
        styles.iconButton,
        { backgroundColor: pressed ? pressedFill : fill, opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {busy ? <ActivityIndicator size="small" color={ink} /> : <Icon name={icon} size={20} color={ink} />}
    </Tappable>
  );
}

/**
 * The top of every screen. `large` is for the home screen: a big title with the actions beside it.
 * Other screens get Back, an optional mark, the title, and their actions.
 */
export function Header({
  title,
  subtitle,
  subtitleMono = false,
  leading,
  onBack,
  actions,
  large = false,
}: {
  title: string;
  subtitle?: ReactNode;
  subtitleMono?: boolean;
  leading?: ReactNode;
  onBack?: () => void;
  actions?: ReactNode;
  large?: boolean;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const sub =
    typeof subtitle === "string" ? (
      <Text style={[styles.meta, { color: palette.muted }, subtitleMono ? styles.mono : null]} numberOfLines={1}>
        {subtitle}
      </Text>
    ) : (
      subtitle
    );
  if (large) {
    return (
      <View style={[styles.largeHeader, { paddingTop: insets.top + space.md }]}>
        <View style={[styles.headerText, styles.headerTextLarge]}>
          <Text
            accessibilityRole="header"
            style={[styles.largeTitle, { color: palette.text }]}
            numberOfLines={1}
            adjustsFontSizeToFit
            minimumFontScale={0.75}
          >
            {title}
          </Text>
          {sub}
        </View>
        {actions ? <View style={styles.headerActions}>{actions}</View> : null}
      </View>
    );
  }
  return (
    <View style={[styles.header, { paddingTop: insets.top + space.xs }]}>
      {onBack ? <IconButton icon="arrowLeft" label="Back" variant="plain" onPress={onBack} /> : null}
      {leading ? <View style={styles.headerLeading}>{leading}</View> : null}
      <View style={styles.headerText}>
        <Text accessibilityRole="header" style={[styles.headerTitle, { color: palette.text }]} numberOfLines={1}>
          {title}
        </Text>
        {sub}
      </View>
      {actions ? <View style={styles.headerActions}>{actions}</View> : null}
    </View>
  );
}

export function StatusDot({ tone }: { tone: Tone }) {
  const palette = usePalette();
  return <View style={[styles.statusDot, { backgroundColor: palette.tones[tone].ink }]} />;
}

/** A process or connection state: a dot pill, as on the desktop, with the word in the state's color. */
export function StatusText({ label, tone }: { label: string; tone: Tone }) {
  const palette = usePalette();
  return (
    <View style={[styles.status, { backgroundColor: palette.tones[tone].soft }]}>
      <StatusDot tone={tone} />
      <Text style={[styles.statusLabel, { color: palette.tones[tone].ink }]} numberOfLines={1}>
        {label}
      </Text>
    </View>
  );
}

export type NoticeTone = "info" | "warning" | "error";

/** Says what happened next to the thing it is about, and what to do next. */
export function Notice({
  tone,
  title,
  message,
  action,
}: {
  tone: NoticeTone;
  title?: string;
  message: string;
  action?: { label: string; onPress: () => void } | undefined;
}) {
  const palette = usePalette();
  const colors = palette.tones[tone === "error" ? "red" : tone === "warning" ? "amber" : "blue"];
  return (
    <View
      accessibilityRole={tone === "error" ? "alert" : "summary"}
      accessibilityLiveRegion="polite"
      style={[styles.notice, { backgroundColor: colors.soft }]}
    >
      <View style={styles.noticeIcon}>
        <Icon name="alert" size={18} color={colors.ink} />
      </View>
      <View style={styles.noticeText}>
        {title ? <Text style={[styles.noticeTitle, { color: palette.text }]}>{title}</Text> : null}
        <Text selectable style={[styles.footnote, { color: palette.text }]}>
          {message}
        </Text>
        {action ? (
          <View style={styles.noticeAction}>
            <Button label={action.label} onPress={action.onPress} />
          </View>
        ) : null}
      </View>
    </View>
  );
}

export function Field({
  label,
  hint,
  error,
  monospace = false,
  ...input
}: TextInputProps & {
  label?: string | undefined;
  hint?: string | undefined;
  error?: string | undefined;
  monospace?: boolean;
}) {
  const palette = usePalette();
  const [focused, setFocused] = useState(false);
  return (
    <View style={styles.field}>
      {label ? <Text style={[styles.fieldLabel, { color: palette.muted }]}>{label}</Text> : null}
      <TextInput
        placeholderTextColor={palette.dim}
        selectionColor={palette.accent}
        cursorColor={palette.accent}
        {...(label ? { accessibilityLabel: label } : {})}
        {...input}
        onFocus={(event) => {
          setFocused(true);
          input.onFocus?.(event);
        }}
        onBlur={(event) => {
          setFocused(false);
          input.onBlur?.(event);
        }}
        style={[
          styles.input,
          monospace ? styles.inputMono : null,
          {
            color: palette.text,
            backgroundColor: palette.well,
            borderColor: error ? palette.tones.red.ink : focused ? palette.accent : palette.border,
          },
          input.style,
        ]}
      />
      {error ? (
        <Text accessibilityLiveRegion="polite" style={[styles.fieldNote, { color: palette.tones.red.ink }]}>
          {error}
        </Text>
      ) : hint ? (
        <Text style={[styles.fieldNote, { color: palette.muted }]}>{hint}</Text>
      ) : null}
    </View>
  );
}

/**
 * A titled list straight on the page, its rows apart by hairlines. The rows reach the screen's edges, so it goes in a
 * column padded by GUTTER.
 */
/** The search field of a screen: a magnifier, the words, and a way to clear them. */
export function SearchField({
  value,
  onChangeText,
  label,
  ...input
}: TextInputProps & { value: string; onChangeText: (text: string) => void; label: string }) {
  const palette = usePalette();
  return (
    <View style={[styles.search, { backgroundColor: palette.surface, borderColor: palette.border }]}>
      <Icon name="search" size={18} color={palette.dim} />
      <TextInput
        accessibilityLabel={label}
        value={value}
        onChangeText={onChangeText}
        placeholderTextColor={palette.dim}
        selectionColor={palette.accent}
        cursorColor={palette.accent}
        returnKeyType="search"
        autoCapitalize="none"
        autoCorrect={false}
        {...input}
        style={[styles.searchInput, { color: palette.text }]}
      />
      {value ? (
        <Tappable
          accessibilityRole="button"
          accessibilityLabel="Clear search"
          onPress={() => onChangeText("")}
          focusRadius={radius.round}
          style={styles.searchClear}
        >
          <Icon name="x" size={16} color={palette.muted} />
        </Tappable>
      ) : null}
    </View>
  );
}

export function Section({
  title,
  aside,
  footer,
  children,
}: {
  title?: string | undefined;
  aside?: ReactNode;
  footer?: string | undefined;
  children: ReactNode;
}) {
  const palette = usePalette();
  const items = Children.toArray(children);
  return (
    <View style={styles.section}>
      {title || aside ? (
        <View style={styles.sectionHead}>
          {title ? (
            <Text accessibilityRole="header" style={[styles.sectionTitle, { color: palette.muted }]} numberOfLines={1}>
              {title}
            </Text>
          ) : (
            <View style={styles.grow} />
          )}
          {aside}
        </View>
      ) : null}
      {items.length > 0 ? (
        <View style={styles.bleed}>
          {items.map((child, index) => (
            <Fragment key={isValidElement(child) && child.key !== null ? child.key : index}>
              {index > 0 ? <View style={[styles.divider, { backgroundColor: palette.separator }]} /> : null}
              {child}
            </Fragment>
          ))}
        </View>
      ) : null}
      {footer ? <Text style={[styles.sectionFooter, { color: palette.muted }]}>{footer}</Text> : null}
    </View>
  );
}

/** Content of its own on the page, such as a chart, with a hairline above unless it is the `first`. */
export function Block({ first = false, children }: { first?: boolean; children: ReactNode }) {
  const palette = usePalette();
  return (
    <View
      style={[
        styles.bleed,
        styles.block,
        first ? styles.blockFirst : { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: palette.border },
      ]}
    >
      {children}
    </View>
  );
}

/** A row in a Section. Without `onPress` it is plain content. Read as one phrase by screen readers. */
export function Row({
  leading,
  title,
  titleMono = false,
  subtitle,
  subtitleMono = false,
  detail,
  trailing,
  chevron = false,
  onPress,
  onLongPress,
  disabled = false,
  tone = "default",
  accessibilityLabel,
  accessibilityHint,
}: {
  leading?: ReactNode;
  title: string;
  titleMono?: boolean;
  subtitle?: string | undefined;
  subtitleMono?: boolean;
  detail?: string | undefined;
  trailing?: ReactNode;
  chevron?: boolean;
  onPress?: (() => void) | undefined;
  /** Opens the row's actions, the same ones a swipe shows. */
  onLongPress?: (() => void) | undefined;
  disabled?: boolean;
  tone?: "default" | "danger" | "muted";
  accessibilityLabel?: string;
  accessibilityHint?: string;
}) {
  const palette = usePalette();
  const titleColor = tone === "danger" ? palette.tones.red.ink : tone === "muted" ? palette.muted : palette.text;
  const content = (
    <>
      {leading ? <View style={styles.rowLeading}>{leading}</View> : null}
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: titleColor }, titleMono ? styles.mono : null]} numberOfLines={1}>
          {title}
        </Text>
        {subtitle ? (
          <Text style={[styles.meta, { color: palette.muted }, subtitleMono ? styles.mono : null]} numberOfLines={1}>
            {subtitle}
          </Text>
        ) : null}
        {detail ? (
          <Text style={[styles.footnote, { color: palette.muted }]} numberOfLines={2}>
            {detail}
          </Text>
        ) : null}
      </View>
      {trailing}
      {chevron ? <Icon name="chevronRight" size={18} color={palette.dim} /> : null}
    </>
  );
  if (!onPress) {
    return (
      <View style={styles.row} accessible accessibilityLabel={accessibilityLabel ?? spoken(title, subtitle, detail)}>
        {content}
      </View>
    );
  }
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel ?? spoken(title, subtitle, detail)}
      accessibilityState={{ disabled }}
      {...(accessibilityHint ? { accessibilityHint } : {})}
      disabled={disabled}
      onPress={onPress}
      {...(onLongPress ? { onLongPress, delayLongPress: 400 } : {})}
      focusRadius={0}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? palette.raised : "transparent", opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {content}
    </Tappable>
  );
}

function spoken(...parts: (string | undefined)[]): string {
  return parts.filter(Boolean).join(", ");
}

/** One option of a single choice inside a Section. The picked one carries an accent check. */
export function ChoiceRow({
  label,
  description,
  leading,
  checked,
  onPress,
  disabled = false,
  labelMono = false,
}: {
  label: string;
  description?: string | undefined;
  leading?: ReactNode;
  checked: boolean;
  onPress: () => void;
  disabled?: boolean;
  labelMono?: boolean;
}) {
  const palette = usePalette();
  return (
    <Tappable
      accessibilityRole="radio"
      accessibilityState={{ checked, disabled }}
      accessibilityLabel={description ? `${label}, ${description}` : label}
      disabled={disabled}
      onPress={onPress}
      focusRadius={0}
      style={({ pressed }) => [
        styles.row,
        { backgroundColor: pressed ? palette.raised : "transparent", opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {leading ? <View style={styles.rowLeading}>{leading}</View> : null}
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: palette.text }, labelMono ? styles.mono : null]} numberOfLines={1}>
          {label}
        </Text>
        {description ? <Text style={[styles.footnote, { color: palette.muted }]}>{description}</Text> : null}
      </View>
      <View style={styles.check}>
        {checked ? <Icon name="check" size={20} color={palette.accent} strokeWidth={2.25} /> : null}
      </View>
    </Tappable>
  );
}

/** Two or three options side by side. The picked one gets a neutral surface fill, as on the desktop. */
export function Segmented<T extends string>({
  options,
  value,
  onChange,
  label,
  compact = false,
}: {
  options: readonly { value: T; label: string; disabled?: boolean }[];
  value: T;
  onChange: (value: T) => void;
  label: string;
  compact?: boolean;
}) {
  const palette = usePalette();
  return (
    <View
      accessibilityRole="radiogroup"
      accessibilityLabel={label}
      style={[styles.segmented, compact ? styles.segmentedCompact : null, { backgroundColor: palette.raised }]}
    >
      {options.map((option) => {
        const selected = option.value === value;
        return (
          <Tappable
            key={option.value}
            accessibilityRole="radio"
            accessibilityState={{ checked: selected, disabled: option.disabled === true }}
            accessibilityLabel={option.label}
            disabled={option.disabled}
            onPress={() => onChange(option.value)}
            hitSlop={compact ? { top: 4, bottom: 4 } : undefined}
            focusRadius={compact ? 9 : (TAP - 2) / 2}
            style={[
              styles.segment,
              compact ? styles.segmentCompact : null,
              selected ? styles.segmentSelected : null,
              {
                backgroundColor: selected ? palette.thumb : "transparent",
                borderColor: selected ? palette.border : "transparent",
                opacity: option.disabled ? 0.45 : 1,
              },
            ]}
          >
            <Text
              style={[
                styles.segmentLabel,
                compact ? styles.segmentLabelCompact : null,
                { color: selected ? palette.text : palette.muted },
              ]}
              numberOfLines={1}
            >
              {option.label}
            </Text>
          </Tappable>
        );
      })}
    </View>
  );
}

/** A screen that ends where the keyboard starts. The inner view shrinks too, which a dock pinned to the bottom needs. */
export function AboveKeyboard({ children }: { children: ReactNode }) {
  const palette = usePalette();
  return (
    <KeyboardAvoidingView behavior="padding" style={{ flex: 1, backgroundColor: palette.canvas }}>
      <View style={{ flex: 1 }}>{children}</View>
    </KeyboardAvoidingView>
  );
}

export function EmptyState({
  icon,
  title,
  message,
  action,
  busy = false,
}: {
  icon?: IconName;
  title: string;
  message?: string | undefined;
  action?: { label: string; onPress: () => void; variant?: ButtonVariant } | undefined;
  busy?: boolean;
}) {
  const palette = usePalette();
  return (
    <View style={styles.empty} accessibilityLiveRegion="polite">
      {busy ? (
        <ActivityIndicator color={palette.muted} accessibilityLabel={title} />
      ) : icon ? (
        <Icon name={icon} size={28} color={palette.dim} strokeWidth={1.5} />
      ) : null}
      <Text style={[styles.emptyTitle, { color: palette.text }]}>{title}</Text>
      {message ? <Text style={[styles.emptyMessage, { color: palette.muted }]}>{message}</Text> : null}
      {action ? (
        <View style={styles.emptyAction}>
          <Button label={action.label} onPress={action.onPress} variant={action.variant ?? "secondary"} />
        </View>
      ) : null}
    </View>
  );
}

/** A box for something out of the ordinary, such as a usage limit or a step to do. Lists and pages go without one. */
export function Card({
  children,
  edge,
  style,
}: {
  children: ReactNode;
  /** A state color for the edge, such as amber while an agent waits on the person. */
  edge?: string | undefined;
  style?: StyleProp<ViewStyle>;
}) {
  const palette = usePalette();
  return (
    <View
      style={[
        styles.card,
        {
          backgroundColor: palette.surface,
          borderColor: edge ?? palette.border,
          borderWidth: edge ? 1.5 : StyleSheet.hairlineWidth,
        },
        style,
      ]}
    >
      {children}
    </View>
  );
}

let reducedMotion = false;
const motionListeners = new Set<() => void>();
let motionWatched = false;

/** One system listener for the whole app: every row of a list asks for this. */
function followMotion(listener: () => void): () => void {
  motionListeners.add(listener);
  if (!motionWatched) {
    motionWatched = true;
    const set = (reduced: boolean) => {
      if (reducedMotion === reduced) return;
      reducedMotion = reduced;
      for (const notify of motionListeners) notify();
    };
    void AccessibilityInfo.isReduceMotionEnabled().then(set);
    AccessibilityInfo.addEventListener("reduceMotionChanged", set);
  }
  return () => motionListeners.delete(listener);
}

export function useReducedMotion(): boolean {
  return useSyncExternalStore(followMotion, () => reducedMotion);
}

/** Whether a screen reader is on, so controls behind a long press can show as buttons instead. */
export function useScreenReader(): boolean {
  const [on, setOn] = useState(false);
  useEffect(() => {
    void AccessibilityInfo.isScreenReaderEnabled().then(setOn);
    const subscription = AccessibilityInfo.addEventListener("screenReaderChanged", setOn);
    return () => subscription.remove();
  }, []);
  return on;
}

/**
 * Words that fade in and out while work runs, in place of the desktop's sweeping band. A band needs every letter to be
 * its own animated view, which made each new step lay out dozens of them. With reduced motion it is plain muted text.
 */
export function ShimmerText({ text, style }: { text: string; style?: StyleProp<TextStyle> }) {
  const palette = usePalette();
  const reduced = useReducedMotion();
  const glow = useRef(new Animated.Value(1)).current;

  useEffect(() => {
    if (reduced) return;
    const fade = (toValue: number) =>
      Animated.timing(glow, { toValue, duration: 1_100, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
    const loop = Animated.loop(Animated.sequence([fade(0.6), fade(1)]));
    loop.start();
    return () => {
      loop.stop();
      glow.setValue(1);
    };
  }, [reduced, glow]);

  return (
    <Animated.Text
      style={[style, styles.shimmer, reduced ? { color: palette.muted } : { color: palette.text, opacity: glow }]}
      numberOfLines={1}
    >
      {text}
    </Animated.Text>
  );
}

/**
 * The desktop's stop control: a small square inside a ring. The ring turns in the Working blue while
 * the agent works, speeds up after a press until the work has ended, and stays still for an idle
 * agent. Pressing turns it red. With reduced motion it keeps turning, slowly, because it carries meaning.
 */
export function StopButton({
  label,
  running,
  stopping,
  disabled = false,
  onPress,
}: {
  label: string;
  running: boolean;
  stopping: boolean;
  disabled?: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  const reduced = useReducedMotion();
  const spin = useRef(new Animated.Value(0)).current;
  const turning = running || stopping;

  useEffect(() => {
    if (!turning) {
      spin.stopAnimation();
      spin.setValue(0);
      return;
    }
    const duration = (stopping ? 450 : 1400) * (reduced ? 3 : 1);
    spin.setValue(0);
    const loop = Animated.loop(
      Animated.timing(spin, { toValue: 1, duration, easing: Easing.linear, useNativeDriver: true }),
    );
    loop.start();
    return () => loop.stop();
  }, [turning, stopping, reduced, spin]);

  const rotate = spin.interpolate({ inputRange: [0, 1], outputRange: ["0deg", "360deg"] });
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: disabled || stopping, busy: stopping }}
      disabled={disabled || stopping}
      onPress={onPress}
      hitSlop={4}
      focusRadius={TAP / 2}
      style={({ pressed }) => [
        styles.iconButton,
        { backgroundColor: pressed ? palette.overlay : palette.raised, opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {({ pressed }) => {
        const ring = pressed ? palette.tones.red.ink : turning ? palette.tones.blue.ink : palette.dim;
        const square = pressed ? palette.tones.red.ink : palette.text;
        return (
          <>
            <Animated.View style={{ transform: [{ rotate }] }}>
              <Svg width={24} height={24} viewBox="0 0 24 24">
                <Circle
                  cx="12"
                  cy="12"
                  r="10"
                  fill="none"
                  stroke={ring}
                  strokeWidth={2}
                  strokeLinecap="round"
                  {...(turning ? { strokeDasharray: "44 19" } : {})}
                />
              </Svg>
            </Animated.View>
            <View style={styles.stopSquare} pointerEvents="none">
              <Svg width={8} height={8} viewBox="0 0 8 8">
                <Rect width="8" height="8" rx="1.5" fill={square} />
              </Svg>
            </View>
          </>
        );
      }}
    </Tappable>
  );
}

/**
 * A panel that rises from the bottom over a dim scrim, for a short list of choices or a small form.
 * It closes on a tap outside, Back, or a pick.
 */
export function Sheet({
  visible,
  title,
  subtitle,
  headerRight,
  onClose,
  children,
}: {
  visible: boolean;
  title?: string | undefined;
  subtitle?: string | undefined;
  headerRight?: ReactNode;
  onClose: () => void;
  children: ReactNode;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const reduced = useReducedMotion();
  const rise = useRef(new Animated.Value(0)).current;

  useEffect(() => {
    if (!visible) return;
    if (reduced) {
      rise.setValue(1);
      return;
    }
    rise.setValue(0);
    Animated.timing(rise, {
      toValue: 1,
      duration: 160,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [visible, reduced, rise]);

  const translateY = rise.interpolate({ inputRange: [0, 1], outputRange: [24, 0] });
  return (
    <Modal visible={visible} transparent animationType="none" statusBarTranslucent onRequestClose={onClose}>
      <KeyboardAvoidingView behavior="padding" style={styles.sheetRoot}>
        <Animated.View style={[styles.scrim, { opacity: rise }]}>
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel="Close"
            onPress={onClose}
          />
        </Animated.View>
        <Animated.View
          accessibilityViewIsModal
          style={[
            styles.sheet,
            {
              backgroundColor: palette.sheet,
              borderColor: palette.border,
              paddingBottom: insets.bottom + space.md,
              opacity: rise,
              transform: [{ translateY }],
            },
          ]}
        >
          <View style={[styles.sheetHandle, { backgroundColor: palette.borderStrong }]} />
          {title || headerRight ? (
            <View style={styles.sheetHeadRow}>
              <View style={styles.sheetHeadText}>
                {title ? (
                  <Text
                    accessibilityRole="header"
                    style={[styles.sheetTitle, { color: palette.text }]}
                    numberOfLines={1}
                  >
                    {title}
                  </Text>
                ) : null}
                {subtitle ? (
                  <Text style={[styles.meta, { color: palette.muted }]} numberOfLines={2}>
                    {subtitle}
                  </Text>
                ) : null}
              </View>
              {headerRight}
            </View>
          ) : null}
          <View style={styles.sheetBody}>{children}</View>
        </Animated.View>
      </KeyboardAvoidingView>
    </Modal>
  );
}

/** One choice or action in a Sheet. `checked` makes it part of a single choice. */
export function SheetOption({
  label,
  description,
  leading,
  icon,
  checked,
  tone = "default",
  disabled = false,
  labelMono = false,
  onPress,
}: {
  label: string;
  description?: string | undefined;
  leading?: ReactNode;
  icon?: IconName;
  checked?: boolean;
  tone?: "default" | "danger";
  disabled?: boolean;
  labelMono?: boolean;
  onPress: () => void;
}) {
  const palette = usePalette();
  const ink = tone === "danger" ? palette.tones.red.ink : palette.text;
  return (
    <Tappable
      accessibilityRole={checked === undefined ? "button" : "radio"}
      accessibilityState={{ disabled, ...(checked === undefined ? {} : { checked }) }}
      accessibilityLabel={description ? `${label}, ${description}` : label}
      disabled={disabled}
      onPress={onPress}
      focusRadius={radius.md}
      style={({ pressed }) => [
        styles.sheetOption,
        { backgroundColor: pressed ? palette.overlay : "transparent", opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {leading || icon ? (
        <View style={styles.rowLeading}>{leading ?? (icon ? <Icon name={icon} size={20} color={ink} /> : null)}</View>
      ) : null}
      <View style={styles.rowText}>
        <Text style={[styles.rowTitle, { color: ink }, labelMono ? styles.mono : null]} numberOfLines={1}>
          {label}
        </Text>
        {description ? (
          <Text style={[styles.footnote, { color: palette.muted }]} numberOfLines={2}>
            {description}
          </Text>
        ) : null}
      </View>
      {checked !== undefined ? (
        <View style={styles.check}>
          {checked ? <Icon name="check" size={20} color={palette.accent} strokeWidth={2.25} /> : null}
        </View>
      ) : null}
    </Tappable>
  );
}

export type SwipeAction = {
  label: string;
  icon: IconName;
  tone?: "default" | "danger";
  onPress: () => void;
};

const SWIPE_ACTION_WIDTH = 76;

/** Only one row shows its actions at a time, the way phone lists behave. */
let closeOpenSwipe: (() => void) | undefined;

/** What swipe rows lie on when it is not the page, so they can hide their actions behind the same color. */
export const RowGround = createContext<string | undefined>(undefined);

/**
 * A list row that slides left to show its actions, as in a phone's mail app. Rows should also open
 * the same actions on a long press, since a swipe is hard to find and to do with a screen reader.
 */
export function SwipeRow({
  actions,
  children,
}: {
  /** Read once a swipe starts, so a long list does not build buttons nobody sees. None leaves the row still. */
  actions: (() => readonly SwipeAction[]) | undefined;
  children: ReactNode;
}) {
  const palette = usePalette();
  const ground = useContext(RowGround) ?? palette.canvas;
  const [swiped, setSwiped] = useState(false);
  const shown = swiped ? (actions?.() ?? []) : [];
  const reduced = useReducedMotion();
  const x = useRef(new Animated.Value(0)).current;
  const offset = useRef(0);
  const width = useRef(0);
  const latest = useRef(actions);
  latest.current = actions;
  const [open, setOpen] = useState(false);
  const motion = useRef({ reduced });
  motion.current.reduced = reduced;

  const settle = useRef((to: number) => {
    offset.current = to;
    setOpen(to !== 0);
    if (to !== 0) {
      if (closeOpenSwipe !== close.current) closeOpenSwipe?.();
      closeOpenSwipe = close.current;
    } else if (closeOpenSwipe === close.current) {
      closeOpenSwipe = undefined;
    }
    if (motion.current.reduced) x.setValue(to);
    else Animated.spring(x, { toValue: to, useNativeDriver: true, speed: 22, bounciness: 0 }).start();
  }).current;
  const close = useRef(() => settle(0));

  useEffect(
    () => () => {
      if (closeOpenSwipe === close.current) closeOpenSwipe = undefined;
    },
    [],
  );

  const pan = useRef(
    PanResponder.create({
      onPanResponderGrant: () => {
        width.current = (latest.current?.().length ?? 0) * SWIPE_ACTION_WIDTH;
        setSwiped(true);
      },
      onMoveShouldSetPanResponderCapture: (_event, gesture) =>
        latest.current !== undefined && Math.abs(gesture.dx) > 10 && Math.abs(gesture.dx) > Math.abs(gesture.dy) * 1.5,
      onPanResponderTerminationRequest: () => false,
      onPanResponderMove: (_event, gesture) => {
        const next = Math.min(0, Math.max(-width.current - 24, offset.current + gesture.dx));
        x.setValue(next);
      },
      onPanResponderRelease: (_event, gesture) => {
        const end = offset.current + gesture.dx;
        const reveal = gesture.vx < -0.3 || (gesture.vx <= 0.3 && end < -width.current / 2);
        settle(reveal ? -width.current : 0);
      },
      onPanResponderTerminate: () => settle(offset.current),
    }),
  ).current;

  return (
    <View style={styles.swipe}>
      <View
        style={styles.swipeActions}
        importantForAccessibility={open ? "auto" : "no-hide-descendants"}
        accessibilityElementsHidden={!open}
      >
        {shown.map((action) => {
          const danger = action.tone === "danger";
          const ink = danger ? palette.dangerInk : palette.text;
          return (
            <Tappable
              key={action.label}
              accessibilityRole="button"
              accessibilityLabel={action.label}
              focusRadius={0}
              onPress={() => {
                settle(0);
                action.onPress();
              }}
              style={({ pressed }) => [
                styles.swipeAction,
                {
                  backgroundColor: danger
                    ? pressed
                      ? palette.dangerPressed
                      : palette.danger
                    : pressed
                      ? palette.borderStrong
                      : palette.overlay,
                },
              ]}
            >
              <Icon name={action.icon} size={20} color={ink} />
              <Text style={[styles.swipeLabel, { color: ink }]} numberOfLines={1}>
                {action.label}
              </Text>
            </Tappable>
          );
        })}
      </View>
      <Animated.View {...pan.panHandlers} style={{ backgroundColor: ground, transform: [{ translateX: x }] }}>
        {children}
        {open ? (
          <Pressable
            style={StyleSheet.absoluteFill}
            accessibilityRole="button"
            accessibilityLabel="Hide actions"
            onPress={close.current}
          />
        ) : null}
      </Animated.View>
    </View>
  );
}

/**
 * A quiet composer control: icon, label, and a small chevron when it opens a list, as on the desktop.
 * Without `onPress` it is a static chip for a setting the agent keeps for the whole chat.
 */
export function Chip({
  label,
  leading,
  accessibilityLabel,
  dimLabel = false,
  onPress,
  disabled = false,
}: {
  label: string;
  leading?: ReactNode;
  accessibilityLabel: string;
  /** An unset choice reads dim, so a choice the person made stands out. */
  dimLabel?: boolean;
  onPress?: (() => void) | undefined;
  disabled?: boolean;
}) {
  const palette = usePalette();
  const content = (
    <>
      {leading}
      <Text style={[styles.chipLabel, { color: dimLabel ? palette.dim : palette.text }]} numberOfLines={1}>
        {label}
      </Text>
      {onPress ? <Icon name="chevronDown" size={14} color={palette.dim} /> : null}
    </>
  );
  if (!onPress) {
    return (
      <View style={styles.chip} accessible accessibilityLabel={accessibilityLabel}>
        {content}
      </View>
    );
  }
  return (
    <Tappable
      accessibilityRole="button"
      accessibilityLabel={accessibilityLabel}
      accessibilityState={{ disabled }}
      disabled={disabled}
      onPress={onPress}
      focusRadius={radius.sm}
      style={({ pressed }) => [
        styles.chip,
        { backgroundColor: pressed ? palette.overlay : "transparent", opacity: disabled ? 0.45 : 1 },
      ]}
    >
      {content}
    </Tappable>
  );
}

export const styles = StyleSheet.create({
  focusRing: { position: "absolute", top: -3, left: -3, right: -3, bottom: -3, borderWidth: 2, pointerEvents: "none" },
  grow: { flexGrow: 1, flexBasis: 0 },
  mono: { fontFamily: mono },
  meta: { ...type.meta },
  footnote: { ...type.footnote },
  button: {
    minHeight: TAP,
    minWidth: TAP,
    paddingHorizontal: space.lg,
    borderRadius: TAP / 2,
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: space.sm,
  },
  buttonLarge: { minHeight: 52, paddingHorizontal: space.xl, borderRadius: 26 },
  buttonLabel: { ...type.body, fontWeight: "600" },
  shimmer: { flexShrink: 1, minWidth: 0 },
  iconButton: {
    width: TAP,
    height: TAP,
    borderRadius: TAP / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  header: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.xs,
    paddingHorizontal: space.sm,
    paddingBottom: space.sm,
  },
  largeHeader: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingBottom: space.sm,
  },
  headerLeading: { paddingLeft: space.xs, paddingRight: space.xxs },
  search: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.sm,
    minHeight: TAP,
    paddingLeft: space.md + 2,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  searchInput: { flex: 1, minWidth: 0, minHeight: TAP, ...type.body, lineHeight: undefined, paddingVertical: 0 },
  searchClear: { width: TAP, height: TAP, alignItems: "center", justifyContent: "center" },
  headerText: { flex: 1, minHeight: TAP, justifyContent: "center", gap: 1, paddingHorizontal: space.xs },
  headerTextLarge: { paddingHorizontal: 0 },
  headerTitle: { ...type.headline, fontWeight: "600" },
  largeTitle: { ...type.largeTitle, fontWeight: "700", letterSpacing: -0.4 },
  headerActions: { flexDirection: "row", alignItems: "center", gap: space.sm },
  status: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    alignSelf: "center",
    gap: 6,
    flexShrink: 1,
    height: 22,
    paddingHorizontal: space.sm + 1,
    borderRadius: radius.round,
  },
  statusDot: { width: 6, height: 6, borderRadius: 3 },
  // Android pads text above and below by default, which sat the word off center in the pill.
  statusLabel: {
    ...type.caption,
    fontWeight: "600",
    includeFontPadding: false,
    textAlignVertical: "center",
  },
  notice: {
    flexDirection: "row",
    gap: space.md,
    padding: space.md,
    paddingRight: space.lg,
    borderRadius: radius.md,
  },
  noticeIcon: { paddingTop: 1 },
  noticeText: { flex: 1, gap: 2 },
  noticeTitle: { ...type.footnote, fontWeight: "600" },
  noticeAction: { flexDirection: "row", marginTop: space.sm },
  field: { gap: space.xs + 2 },
  fieldLabel: { ...type.meta, fontWeight: "600" },
  fieldNote: { ...type.meta },
  input: {
    minHeight: 48,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.md,
    borderRadius: radius.md,
    borderWidth: 1,
    ...type.body,
  },
  inputMono: { fontFamily: mono, ...type.meta },
  section: { gap: space.xs },
  sectionHead: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    minHeight: 28,
  },
  sectionTitle: { flex: 1, ...type.meta, fontWeight: "600" },
  sectionFooter: { ...type.meta, paddingTop: space.xs },
  bleed: { marginHorizontal: -GUTTER },
  block: { paddingHorizontal: GUTTER, paddingVertical: space.lg, gap: space.md },
  blockFirst: { paddingTop: space.xs },
  divider: { height: StyleSheet.hairlineWidth, marginLeft: space.lg },
  row: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingVertical: space.md,
  },
  rowLeading: { minWidth: 24, alignItems: "center", justifyContent: "center" },
  rowText: { flex: 1, minWidth: 0, gap: 2 },
  rowTitle: { ...type.body, fontWeight: "500" },
  check: { width: 24, alignItems: "center" },
  segmented: { flexDirection: "row", padding: 3, borderRadius: radius.round, gap: 3 },
  segmentedCompact: { padding: 3, borderRadius: 11, gap: 2 },
  segment: {
    flex: 1,
    minHeight: TAP - 4,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space.sm,
  },
  segmentCompact: { minHeight: 34, borderRadius: 8 },
  segmentSelected: {
    shadowColor: "#000",
    shadowOpacity: 0.06,
    shadowRadius: 3,
    shadowOffset: { width: 0, height: 1 },
    elevation: 1,
  },
  segmentLabel: { ...type.footnote, fontWeight: "600" },
  segmentLabelCompact: { ...type.meta, fontWeight: "600" },
  empty: { alignItems: "center", justifyContent: "center", gap: space.sm, padding: space.xl, flexGrow: 1 },
  emptyTitle: { ...type.headline, fontWeight: "600", textAlign: "center", marginTop: space.xs },
  emptyMessage: { ...type.footnote, textAlign: "center", maxWidth: 320 },
  emptyAction: { marginTop: space.md },
  card: { borderRadius: radius.island, padding: space.lg, gap: space.md },
  stopSquare: { position: "absolute", alignItems: "center", justifyContent: "center" },
  sheetRoot: { flex: 1, justifyContent: "flex-end" },
  scrim: { ...StyleSheet.absoluteFill, backgroundColor: "rgba(0, 0, 0, 0.55)" },
  sheet: {
    borderTopLeftRadius: 24,
    borderTopRightRadius: 24,
    borderTopWidth: StyleSheet.hairlineWidth,
    paddingTop: space.sm,
    gap: space.xs,
  },
  sheetHandle: { alignSelf: "center", width: 36, height: 4, borderRadius: 2, marginBottom: space.xs },
  sheetHeadRow: {
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.lg,
    paddingTop: space.xs,
    paddingBottom: space.sm,
  },
  sheetHeadText: { flex: 1, minWidth: 0, gap: 2 },
  sheetTitle: { ...type.headline, fontWeight: "600" },
  sheetBody: { paddingHorizontal: space.sm },
  sheetOption: {
    minHeight: 56,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    paddingHorizontal: space.md + 2,
    paddingVertical: space.sm + 2,
    borderRadius: radius.md,
  },
  swipe: { overflow: "hidden" },
  swipeActions: { ...StyleSheet.absoluteFill, flexDirection: "row", justifyContent: "flex-end" },
  swipeAction: { width: SWIPE_ACTION_WIDTH, alignItems: "center", justifyContent: "center", gap: space.xs },
  swipeLabel: { ...type.caption, fontWeight: "600" },
  chip: {
    minHeight: TAP,
    flexDirection: "row",
    alignItems: "center",
    gap: 6,
    paddingHorizontal: space.sm + 2,
    borderRadius: radius.sm,
    flexShrink: 1,
    minWidth: 0,
  },
  chipLabel: { ...type.meta, fontWeight: "500", flexShrink: 1 },
});

/**
 * An on/off switch in the app's own look: a rounded track that fills with the accent when on, and a white knob
 * that slides across. The whole row it sits in is the tap target; this is what it shows.
 */
export function Toggle({
  value,
  label,
  onChange,
  disabled = false,
}: {
  value: boolean;
  label: string;
  onChange: (value: boolean) => void;
  disabled?: boolean;
}) {
  const palette = usePalette();
  const reduced = useReducedMotion();
  const slide = useRef(new Animated.Value(value ? 1 : 0)).current;
  useEffect(() => {
    if (reduced) {
      slide.setValue(value ? 1 : 0);
      return;
    }
    Animated.timing(slide, {
      toValue: value ? 1 : 0,
      duration: 140,
      easing: Easing.out(Easing.cubic),
      useNativeDriver: true,
    }).start();
  }, [value, reduced, slide]);
  const translateX = slide.interpolate({ inputRange: [0, 1], outputRange: [0, 20] });
  return (
    <Tappable
      accessibilityRole="switch"
      accessibilityLabel={label}
      accessibilityState={{ checked: value, disabled }}
      disabled={disabled}
      onPress={() => onChange(!value)}
      hitSlop={10}
      focusRadius={16}
      style={[
        toggleStyles.track,
        { backgroundColor: value ? palette.accent : palette.overlay, opacity: disabled ? 0.45 : 1 },
      ]}
    >
      <Animated.View style={[toggleStyles.knob, { transform: [{ translateX }] }]} />
    </Tappable>
  );
}

const toggleStyles = StyleSheet.create({
  track: { width: 48, height: 28, borderRadius: 14, padding: 3, justifyContent: "center" },
  knob: {
    width: 22,
    height: 22,
    borderRadius: 11,
    backgroundColor: "#ffffff",
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 2,
    shadowOffset: { width: 0, height: 1 },
    elevation: 2,
  },
});
