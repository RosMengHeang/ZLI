import { type ReactNode, useState } from "react";
import { StyleSheet, Text, TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { addressHost, addressUrl } from "../lib/browserView.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { IconButton, Tappable } from "./components.js";
import { Icon } from "./Icon.js";

/**
 * The top of a page on the phone: one row, so the page gets the rest of the screen. The address shows only the host and
 * takes the whole row while it is edited.
 */
export function BrowserBar({
  url,
  loading,
  onClose,
  onBack,
  onReload,
  onStop,
  onOpen,
  children,
}: {
  url: string;
  loading: boolean;
  onClose: () => void;
  /** Left out when the page has nothing to go back to. */
  onBack?: (() => void) | undefined;
  onReload?: (() => void) | undefined;
  onStop?: (() => void) | undefined;
  onOpen: (url: string) => void;
  /** Buttons after the address. */
  children?: ReactNode;
}) {
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const [draft, setDraft] = useState<string>();
  const [wrong, setWrong] = useState(false);
  const host = addressHost(url);

  const edit = () => {
    setWrong(false);
    setDraft(host ? url : "");
  };
  const submit = () => {
    const next = addressUrl(draft ?? "");
    if (!next) return setWrong(true);
    setDraft(undefined);
    onOpen(next);
  };

  if (draft !== undefined) {
    return (
      <View style={{ paddingTop: insets.top + space.xs }}>
        <View style={styles.row}>
          <View style={[styles.address, { backgroundColor: palette.surface, borderColor: palette.accent }]}>
            <TextInput
              accessibilityLabel="Address"
              autoFocus
              selectTextOnFocus
              value={draft}
              onChangeText={(text) => {
                setWrong(false);
                setDraft(text);
              }}
              onSubmitEditing={submit}
              submitBehavior="submit"
              autoCapitalize="none"
              autoCorrect={false}
              keyboardType="url"
              returnKeyType="go"
              placeholder="example.com or localhost:3000"
              placeholderTextColor={palette.dim}
              selectionColor={palette.accent}
              cursorColor={palette.accent}
              style={[styles.input, { color: palette.text }]}
            />
          </View>
          <IconButton icon="x" label="Stop editing the address" variant="plain" onPress={() => setDraft(undefined)} />
        </View>
        {wrong ? (
          <Text accessibilityLiveRegion="polite" style={[styles.wrong, { color: palette.tones.red.ink }]}>
            That is not an address. Try example.com or localhost:3000.
          </Text>
        ) : null}
      </View>
    );
  }

  const turn = loading && onStop ? { icon: "x" as const, label: "Stop loading", run: onStop } : undefined;
  const again = turn ?? (onReload ? { icon: "reload" as const, label: "Reload", run: onReload } : undefined);
  return (
    <View style={[styles.row, { paddingTop: insets.top + space.xs }]}>
      <IconButton icon="chevronDown" label="Close the browser" variant="plain" onPress={onClose} />
      {onBack ? <IconButton icon="arrowLeft" label="Previous page" variant="plain" onPress={onBack} /> : null}
      <View style={[styles.address, { backgroundColor: palette.surface, borderColor: palette.border }]}>
        <Tappable
          accessibilityRole="button"
          accessibilityLabel={host ? `Address, ${host}` : "Enter an address"}
          accessibilityHint="Opens the address to edit"
          focusRadius={radius.round}
          onPress={edit}
          style={[styles.host, again ? null : { paddingRight: space.lg }]}
        >
          <Text numberOfLines={1} style={[styles.hostText, { color: host ? palette.text : palette.muted }]}>
            {loading ? "Loading " : ""}
            {host || "Enter an address"}
          </Text>
        </Tappable>
        {again ? (
          <Tappable
            accessibilityRole="button"
            accessibilityLabel={again.label}
            focusRadius={radius.round}
            onPress={again.run}
            style={styles.again}
          >
            <Icon name={again.icon} size={16} color={palette.muted} />
          </Tappable>
        ) : null}
      </View>
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", paddingHorizontal: space.xs, paddingBottom: space.xs },
  address: {
    flex: 1,
    minWidth: 0,
    flexDirection: "row",
    alignItems: "center",
    marginHorizontal: space.xs,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
  },
  host: { flex: 1, minWidth: 0, minHeight: TAP, justifyContent: "center", paddingLeft: space.lg },
  hostText: { ...type.footnote, fontWeight: "500", textAlign: "center" },
  again: { width: TAP, height: TAP, alignItems: "center", justifyContent: "center" },
  input: {
    flex: 1,
    minHeight: TAP,
    paddingHorizontal: space.lg,
    paddingVertical: 0,
    ...type.body,
    lineHeight: undefined,
  },
  wrong: { ...type.meta, paddingHorizontal: space.lg, paddingBottom: space.sm },
});
