import { StyleSheet, Text, View } from "react-native";

import { type FolderMoveDirection, moveProjectOrder, type ProjectSection } from "../lib/views.js";
import { useNavigation } from "../navigation.js";
import { usePrefs } from "../PrefsContext.js";
import { space, type, usePalette } from "../theme.js";
import { Section, Sheet, SheetOption, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** Pinning and ordering folders, kept on this phone. */
function useFolderOrder(sections: readonly ProjectSection[]) {
  const { prefs, setPref } = usePrefs();
  const pinned = new Set(prefs.pinnedProjects);
  return {
    pinned,
    togglePin: (projectId: string) =>
      setPref(
        "pinnedProjects",
        pinned.has(projectId)
          ? prefs.pinnedProjects.filter((id) => id !== projectId)
          : [...prefs.pinnedProjects, projectId],
      ),
    moveFolder: (projectId: string, direction: FolderMoveDirection) =>
      setPref(
        "projectOrder",
        moveProjectOrder(sections, projectId, direction, prefs.pinnedProjects, prefs.projectOrder),
      ),
    /** Folders move within the pinned ones or within the rest. */
    bounds: (projectId: string) => {
      const group = sections.filter((s) => pinned.has(s.project.projectId) === pinned.has(projectId));
      const at = group.findIndex((s) => s.project.projectId === projectId);
      return { canUp: at > 0, canDown: at >= 0 && at < group.length - 1 };
    },
  };
}

/** Every folder with its pin and its place, for setting them all in one go. `sections` come in the order shown. */
export function ArrangeFolders({ sections }: { sections: readonly ProjectSection[] }) {
  const palette = usePalette();
  const { pinned: pinnedSet, togglePin, moveFolder, bounds } = useFolderOrder(sections);
  return (
    <View style={local.arrangeList}>
      <Text style={[local.arrangeHint, { color: palette.dim }]}>
        Pin folders to keep them at the top, or move them up and down.
      </Text>
      <Section>
        {sections.map((section) => {
          const id = section.project.projectId;
          const pinned = pinnedSet.has(id);
          const { canUp, canDown } = bounds(id);
          return (
            <View key={id} style={local.arrangeRow}>
              <View style={local.arrangeLeft}>
                <Icon name="folder" size={18} color={pinned ? palette.accent : palette.muted} />
                <View style={local.arrangeText}>
                  <Text style={[local.arrangeName, { color: palette.text }]} numberOfLines={1}>
                    {section.project.name}
                  </Text>
                  {pinned ? <Text style={[local.arrangePinNote, { color: palette.accent }]}>Pinned</Text> : null}
                </View>
              </View>
              <View style={local.arrangeControls}>
                <Tappable
                  accessibilityRole="button"
                  accessibilityLabel={pinned ? `Unpin ${section.project.name}` : `Pin ${section.project.name}`}
                  onPress={() => togglePin(id)}
                  focusRadius={18}
                  style={({ pressed }) => [
                    local.arrangeIconBtn,
                    {
                      backgroundColor: pinned ? palette.tones.blue.soft : "transparent",
                      opacity: pressed ? 0.65 : 1,
                    },
                  ]}
                >
                  <Icon name="pin" size={16} color={pinned ? palette.accent : palette.dim} />
                </Tappable>
                <Tappable
                  accessibilityRole="button"
                  accessibilityLabel={`Move ${section.project.name} up`}
                  disabled={!canUp}
                  onPress={() => moveFolder(id, "up")}
                  focusRadius={18}
                  style={({ pressed }) => [local.arrangeIconBtn, { opacity: !canUp ? 0.28 : pressed ? 0.65 : 1 }]}
                >
                  <Icon name="arrowUp" size={16} color={palette.text} />
                </Tappable>
                <Tappable
                  accessibilityRole="button"
                  accessibilityLabel={`Move ${section.project.name} down`}
                  disabled={!canDown}
                  onPress={() => moveFolder(id, "down")}
                  focusRadius={18}
                  style={({ pressed }) => [local.arrangeIconBtn, { opacity: !canDown ? 0.28 : pressed ? 0.65 : 1 }]}
                >
                  <Icon name="arrowDown" size={16} color={palette.text} />
                </Tappable>
              </View>
            </View>
          );
        })}
      </Section>
    </View>
  );
}

/** What a long press on a folder, or its "..." button, offers. */
export function FolderMenu({
  folder,
  sections,
  online,
  onArrange,
  onClose,
}: {
  folder: ProjectSection | undefined;
  sections: readonly ProjectSection[];
  online: boolean;
  onArrange: () => void;
  onClose: () => void;
}) {
  const navigation = useNavigation();
  const { pinned, togglePin, moveFolder, bounds } = useFolderOrder(sections);
  const id = folder?.project.projectId ?? "";
  const { canUp, canDown } = bounds(id);
  const pick = (run: () => void) => () => {
    onClose();
    run();
  };
  return (
    <Sheet visible={folder !== undefined} title={folder?.project.name} onClose={onClose}>
      <SheetOption
        icon="pin"
        label={pinned.has(id) ? "Unpin folder" : "Pin folder to top"}
        onPress={pick(() => togglePin(id))}
      />
      {canUp ? (
        <>
          <SheetOption icon="arrowUp" label="Move to top" onPress={pick(() => moveFolder(id, "top"))} />
          <SheetOption icon="chevronUp" label="Move up" onPress={pick(() => moveFolder(id, "up"))} />
        </>
      ) : null}
      {canDown ? (
        <>
          <SheetOption icon="chevronDown" label="Move down" onPress={pick(() => moveFolder(id, "down"))} />
          <SheetOption icon="arrowDown" label="Move to bottom" onPress={pick(() => moveFolder(id, "bottom"))} />
        </>
      ) : null}
      {sections.length > 1 ? <SheetOption icon="folder" label="Arrange folders" onPress={pick(onArrange)} /> : null}
      {online ? (
        <SheetOption
          icon="squarePen"
          label="New chat in folder"
          onPress={pick(() => navigation.push({ name: "start", projectId: id }))}
        />
      ) : null}
    </Sheet>
  );
}

const local = StyleSheet.create({
  arrangeList: { gap: space.sm },
  arrangeHint: { ...type.caption, paddingHorizontal: 4 },
  arrangeRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "space-between",
    gap: space.sm,
    minHeight: 54,
    paddingLeft: space.lg,
    paddingRight: space.sm,
    paddingVertical: space.xs,
  },
  arrangeLeft: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: space.md },
  arrangeText: { flex: 1, minWidth: 0, gap: 1 },
  arrangeName: { ...type.body, fontWeight: "600" },
  arrangePinNote: { ...type.caption, fontWeight: "600" },
  arrangeControls: { flexDirection: "row", alignItems: "center", gap: 2 },
  arrangeIconBtn: {
    width: 36,
    height: 36,
    borderRadius: 18,
    alignItems: "center",
    justifyContent: "center",
  },
});
