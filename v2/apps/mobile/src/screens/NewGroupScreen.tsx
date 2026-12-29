import { workProjects } from "@zli-v2/contracts";
import { useState } from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet, Text, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { useLink, useQuietSnapshot } from "../LinkContext.js";
import { buddyRows } from "../lib/buddies.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { radius, space, TAP, type, usePalette } from "../theme.js";
import { BuddyFace } from "../ui/BuddyFace.js";
import { Button, EmptyState, Field, Header, Notice, Section, Tappable } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/**
 * A group, as the desktop makes one: a name, the buddies in it, the one who leads (it answers when nobody is
 * @mentioned and leads the group's work), and the project its work goes to when a message does not say.
 */
export function NewGroupScreen() {
  const navigation = useNavigation();
  const link = useLink();
  const snapshot = useQuietSnapshot();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const rows = buddyRows(snapshot.projection);
  const projects = workProjects(snapshot.projection?.projects ?? []);
  const [name, setName] = useState("");
  const [members, setMembers] = useState<string[]>([]);
  const [chosenLead, setLead] = useState<string>();
  const [projectId, setProjectId] = useState<string>();
  const [tried, setTried] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const online = snapshot.state.kind === "online";

  const lead = chosenLead && members.includes(chosenLead) ? chosenLead : members[0];
  const trimmed = name.trim();
  const nameProblem = trimmed ? undefined : "Name the group.";
  const memberProblem = members.length > 0 ? undefined : "Add at least one buddy.";

  const toggle = (buddyId: string) =>
    setMembers((current) =>
      current.includes(buddyId) ? current.filter((id) => id !== buddyId) : [...current, buddyId],
    );

  const create = async () => {
    setTried(true);
    if (nameProblem || memberProblem || !lead) return;
    setSaving(true);
    setError(undefined);
    const groupId = newId();
    const outcome = await sendCommand(
      link,
      {
        type: "buddies.group.create",
        group: { groupId, name: trimmed, buddyIds: members, leadId: lead, ...(projectId ? { projectId } : {}) },
      },
      "The group could not be made.",
    );
    setSaving(false);
    if (outcome.ok) navigation.replace({ name: "group", groupId });
    else setError(outcome.error);
  };

  if (rows.length === 0) {
    return (
      <View style={[local.screen, { backgroundColor: palette.canvas }]}>
        <Header title="New group" onBack={navigation.back} />
        <EmptyState
          icon="users"
          title="No buddies to group yet"
          message="Make a buddy first, then put buddies who work together in a group."
          action={{ label: "New buddy", onPress: () => navigation.replace({ name: "buddyNew" }) }}
        />
      </View>
    );
  }

  return (
    <KeyboardAvoidingView behavior="padding" style={[local.screen, { backgroundColor: palette.canvas }]}>
      <Header title="New group" onBack={navigation.back} />
      <ScrollView
        contentContainerStyle={[local.content, { paddingBottom: insets.bottom + space.xxl }]}
        keyboardShouldPersistTaps="handled"
      >
        <Field
          label="Name"
          value={name}
          onChangeText={setName}
          placeholder="Such as Website"
          maxLength={60}
          error={tried ? nameProblem : undefined}
        />

        <Section
          title="Members"
          footer={
            tried && memberProblem
              ? memberProblem
              : "The lead answers when a message names nobody, and leads the group's work. Tap Lead to change it."
          }
        >
          {rows.map(({ buddy }) => {
            const on = members.includes(buddy.buddyId);
            const leads = on && lead === buddy.buddyId;
            return (
              <View key={buddy.buddyId} style={local.member}>
                <Tappable
                  accessibilityRole="checkbox"
                  accessibilityState={{ checked: on }}
                  accessibilityLabel={`${buddy.name}${buddy.title ? `, ${buddy.title}` : ""}`}
                  onPress={() => toggle(buddy.buddyId)}
                  focusRadius={0}
                  style={local.memberMain}
                >
                  <View
                    style={[
                      local.check,
                      {
                        borderColor: on ? palette.accent : palette.borderStrong,
                        backgroundColor: on ? palette.accent : "transparent",
                      },
                    ]}
                  >
                    {on ? <Icon name="check" size={14} color={palette.accentInk} strokeWidth={2.5} /> : null}
                  </View>
                  <BuddyFace buddy={buddy} size={32} body />
                  <View style={local.memberText}>
                    <Text style={[local.memberName, { color: palette.text }]} numberOfLines={1}>
                      {buddy.name}
                    </Text>
                    {buddy.title ? (
                      <Text style={[local.memberTitle, { color: palette.muted }]} numberOfLines={1}>
                        {buddy.title}
                      </Text>
                    ) : null}
                  </View>
                </Tappable>
                {on ? (
                  <Tappable
                    accessibilityRole="radio"
                    accessibilityState={{ checked: leads }}
                    accessibilityLabel={`${buddy.name} leads`}
                    onPress={() => setLead(buddy.buddyId)}
                    focusRadius={radius.round}
                    style={[
                      local.lead,
                      {
                        backgroundColor: leads ? palette.primary : palette.well,
                      },
                    ]}
                  >
                    <Icon name="star" size={12} color={leads ? palette.primaryInk : palette.muted} />
                    <Text style={[local.leadText, { color: leads ? palette.primaryInk : palette.muted }]}>Lead</Text>
                  </Tappable>
                ) : null}
              </View>
            );
          })}
        </Section>

        {projects.length > 0 ? (
          <View style={local.groupBlock}>
            <Text style={[local.label, { color: palette.muted }]}>Works in</Text>
            <View style={local.chips}>
              {[undefined, ...projects].map((project) => {
                const id = project?.projectId;
                const on = projectId === id;
                return (
                  <Tappable
                    key={id ?? "any"}
                    accessibilityRole="radio"
                    accessibilityState={{ checked: on }}
                    accessibilityLabel={project?.name ?? "Any project"}
                    onPress={() => setProjectId(id)}
                    focusRadius={radius.round}
                    style={[
                      local.chip,
                      {
                        backgroundColor: on ? palette.primary : palette.surface,
                        borderColor: on ? palette.primary : palette.border,
                      },
                    ]}
                  >
                    <Text style={[local.chipText, { color: on ? palette.primaryInk : palette.text }]}>
                      {project?.name ?? "Any project"}
                    </Text>
                  </Tappable>
                );
              })}
            </View>
          </View>
        ) : null}

        {error ? <Notice tone="error" message={error} /> : null}
        <Button
          label={trimmed ? `Make ${trimmed}` : "Make group"}
          variant="primary"
          busy={saving}
          disabled={!online}
          onPress={() => void create()}
        />
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const local = StyleSheet.create({
  screen: { flex: 1 },
  content: { paddingHorizontal: space.lg, paddingTop: space.sm, gap: space.xl },
  member: { flexDirection: "row", alignItems: "center", paddingRight: space.md },
  memberMain: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space.md,
    minHeight: 60,
    paddingLeft: space.lg,
    paddingVertical: space.sm,
  },
  check: { width: 22, height: 22, borderRadius: 6, borderWidth: 1.5, alignItems: "center", justifyContent: "center" },
  memberText: { flex: 1, minWidth: 0 },
  memberName: { ...type.body, fontWeight: "500" },
  memberTitle: { ...type.caption },
  lead: {
    flexDirection: "row",
    alignItems: "center",
    gap: 4,
    minHeight: 32,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
  },
  leadText: { ...type.caption, fontWeight: "600" },
  groupBlock: { gap: space.sm },
  label: { ...type.footnote, fontWeight: "600", paddingHorizontal: space.xs },
  chips: { flexDirection: "row", flexWrap: "wrap", gap: space.sm },
  chip: {
    minHeight: TAP - 8,
    paddingHorizontal: space.md,
    borderRadius: radius.round,
    borderWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  chipText: { ...type.footnote, fontWeight: "500" },
});
