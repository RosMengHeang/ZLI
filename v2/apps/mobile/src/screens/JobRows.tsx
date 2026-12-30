import type { RuntimeProjection } from "@zli-v2/contracts";

import { jobRows } from "../lib/buddyTeam.js";
import { useNavigation } from "../navigation.js";
import { usePalette } from "../theme.js";
import { Row, Section } from "../ui/components.js";
import { Icon } from "../ui/Icon.js";

/** The jobs of one chat that go on by themselves, and what came of the latest. A press opens the job's own chat. */
export function JobRows({
  projection,
  where,
}: {
  projection: RuntimeProjection | undefined;
  where: { buddyId: string } | { groupId: string };
}) {
  const navigation = useNavigation();
  const palette = usePalette();
  const rows = jobRows(projection, where, new Date());
  if (rows.length === 0) return null;
  return (
    <Section title="Jobs">
      {rows.map(({ taskId, threadId, title, line, busy }) => (
        <Row
          key={taskId}
          leading={<Icon name="zap" size={18} color={busy ? palette.accent : palette.dim} />}
          title={title}
          subtitle={line}
          chevron={threadId !== undefined}
          onPress={threadId ? () => navigation.push({ name: "agent", threadId }) : undefined}
        />
      ))}
    </Section>
  );
}
