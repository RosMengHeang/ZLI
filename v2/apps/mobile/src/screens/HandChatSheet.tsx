import { handChatText } from "@zli-v2/contracts";
import { useState } from "react";
import { ScrollView, StyleSheet, View } from "react-native";

import { useLink, useLinkSnapshot } from "../LinkContext.js";
import { buddyRows } from "../lib/buddies.js";
import { groupRows } from "../lib/buddyTeam.js";
import { sendCommand } from "../lib/launch.js";
import { useNavigation } from "../navigation.js";
import { newId } from "../platform.js";
import { space } from "../theme.js";
import { BuddyFace } from "../ui/BuddyFace.js";
import { Field, Notice, Sheet, SheetOption } from "../ui/components.js";
import { usePastedSecrets } from "../ui/PastedSecrets.js";

/**
 * Hands one chat to a buddy or a group, as the desktop's "Hand to a buddy". The buddy, or the group's lead, reads the
 * chat with its agent tools and goes on from there; its chat then opens.
 */
export function HandChatSheet({
  chat,
  visible,
  onClose,
}: {
  chat: { id: string; title: string; project: string | undefined };
  visible: boolean;
  onClose: () => void;
}) {
  const link = useLink();
  const snapshot = useLinkSnapshot();
  const navigation = useNavigation();
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const groups = groupRows(snapshot.projection).filter((row) => !row.group.paused && row.members.length > 0);
  const buddies = buddyRows(snapshot.projection);
  const online = snapshot.state.kind === "online";
  const pastedSecrets = usePastedSecrets({ draft: note, setDraft: setNote, projectId: undefined, online });
  const blocked = !online || busy !== undefined || pastedSecrets.holding;

  const close = () => {
    setNote("");
    pastedSecrets.drop();
    setError(undefined);
    onClose();
  };
  const hand = async (to: { groupId: string } | { buddyId: string }) => {
    const key = "groupId" in to ? to.groupId : to.buddyId;
    setBusy(key);
    setError(undefined);
    const text = handChatText(chat, note);
    const outcome = await sendCommand(
      link,
      "groupId" in to
        ? { type: "buddies.team.send", messageId: newId(), text, groupId: to.groupId }
        : { type: "buddy.chat.send", buddyId: to.buddyId, messageId: newId(), text },
      "The chat was not handed over.",
    );
    setBusy(undefined);
    if (!outcome.ok) {
      setError(outcome.error);
      return;
    }
    close();
    navigation.push("groupId" in to ? { name: "group", groupId: to.groupId } : { name: "buddy", buddyId: to.buddyId });
  };

  return (
    <Sheet visible={visible} title="Hand this chat to a buddy" subtitle={chat.title} onClose={close}>
      <View style={local.body}>
        <Field
          label="What to do (optional)"
          value={note}
          onChangeText={pastedSecrets.onChangeText}
          editable={!pastedSecrets.holding}
          placeholder="Carry on with what it was doing"
          maxLength={1_000}
        />
        {pastedSecrets.notice}
        {error ? <Notice tone="error" message={error} /> : null}
      </View>
      <ScrollView style={local.list} keyboardShouldPersistTaps="handled">
        {groups.map(({ group, members }) => (
          <SheetOption
            key={group.groupId}
            icon="users"
            label={group.name}
            description={`Group · ${members.map((buddy) => buddy.name).join(", ")}`}
            disabled={blocked}
            onPress={() => void hand({ groupId: group.groupId })}
          />
        ))}
        {buddies.map(({ buddy }) => (
          <SheetOption
            key={buddy.buddyId}
            leading={<BuddyFace buddy={buddy} size={28} body />}
            label={buddy.name}
            description={buddy.title ?? (buddy.role === "primary" ? "Primary" : "Buddy")}
            disabled={blocked}
            onPress={() => void hand({ buddyId: buddy.buddyId })}
          />
        ))}
      </ScrollView>
    </Sheet>
  );
}

const local = StyleSheet.create({
  list: { maxHeight: 360 },
  body: { paddingHorizontal: space.md, paddingBottom: space.sm, gap: space.sm },
});
