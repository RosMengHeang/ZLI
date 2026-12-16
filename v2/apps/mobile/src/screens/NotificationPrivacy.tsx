import { View } from "react-native";

import type { Prefs } from "../lib/prefs.js";
import { usePrefs } from "../PrefsContext.js";
import { space } from "../theme.js";
import { Section, Segmented } from "../ui/components.js";

export function NotificationPrivacy() {
  const { prefs, setPref } = usePrefs();
  return (
    <Section
      title="Notification content"
      footer="Private shows only a ZLI update. Detailed can show agent names, replies and commands on your lock screen and send them through Expo. Off stops alerts. Push changes apply when your desktop reconnects."
    >
      <View style={{ padding: space.lg }}>
        <Segmented<Prefs["notificationContent"]>
          label="Notification content"
          value={prefs.notificationContent}
          onChange={(value) => setPref("notificationContent", value)}
          options={[
            { value: "private", label: "Private" },
            { value: "detailed", label: "Detailed" },
            { value: "off", label: "Off" },
          ]}
        />
      </View>
    </Section>
  );
}
