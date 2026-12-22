import type { MobileButton, MobileDevice } from "@zli-v2/contracts";
import type { DeviceRequest, RemoteTransport } from "@zli-v2/remote-protocol";
import { useEffect, useRef, useState } from "react";
import {
  Alert,
  AppState,
  KeyboardAvoidingView,
  Modal,
  Platform,
  ScrollView,
  Text,
  TextInput,
  View,
} from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { WebView } from "react-native-webview";
import { useLink } from "../LinkContext.js";
import { radius, space, type, usePalette } from "../theme.js";
import { Button, Header, Notice } from "../ui/components.js";
import { devicePlayer } from "./devicePlayer.js";

export function Devices({ close }: { close: () => void }) {
  const link = useLink();
  const palette = usePalette();
  const insets = useSafeAreaInsets();
  const transport = useRef<RemoteTransport | undefined>(undefined);
  const player = useRef<WebView<unknown>>(null);
  const current = useRef<string | undefined>(undefined);
  const [devices, setDevices] = useState<MobileDevice[]>();
  const [selected, setSelected] = useState<string>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState<string>();
  const [full, setFull] = useState(false);
  const [showText, setShowText] = useState(false);
  const [text, setText] = useState("");
  const [mode, setMode] = useState("Opening screen…");
  const device = devices?.find((d) => d.deviceId === selected);
  const driving = device?.lease?.ownerId === "self";
  const send = (request: DeviceRequest) => {
    try {
      if (!transport.current) throw new Error();
      transport.current.send({ type: "gateway.devices", request });
    } catch {
      setError("Disconnected. Close Devices and reconnect.");
    }
  };
  function select(id?: string) {
    current.current = id;
    setSelected(id);
    setFull(false);
    setShowText(false);
    setText("");
    setMode("Opening screen…");
    setError(undefined);
    if (!id) send({ op: "stop" });
  }
  useEffect(() => {
    const stop = new AbortController();
    const background = AppState.addEventListener("change", (state) => {
      if (state === "background") {
        stop.abort();
        close();
      }
    });
    let timer: ReturnType<typeof setInterval> | undefined;
    void link
      .openDevices(stop.signal)
      .then((socket) => {
        if (stop.signal.aborted) return;
        transport.current = socket;
        socket.onClose(() => {
          if (stop.signal.aborted) return;
          clearInterval(timer);
          transport.current = undefined;
          setFull(false);
          setBusy(undefined);
          setError("Device connection closed. Reopen Devices to reconnect.");
        });
        socket.onControl?.((message) => {
          if (message.type !== "gateway.devices" || stop.signal.aborted) return;
          const event = message.event;
          if (event.kind === "error") {
            setBusy(undefined);
            setFull(false);
            setError(event.message);
          } else if (event.kind === "list") {
            setDevices(event.devices);
            setBusy(undefined);
            if (current.current && !event.devices.some((d) => d.deviceId === current.current && d.state === "online")) {
              current.current = undefined;
              setSelected(undefined);
              setFull(false);
              socket.send({ type: "gateway.devices", request: { op: "stop" } });
            }
          } else if (event.deviceId === current.current) {
            if (event.kind === "ended") {
              setFull(false);
              setError(event.reason);
            } else {
              if (event.kind === "still") setMode("Screenshots");
              player.current?.postMessage(JSON.stringify(event));
            }
          }
        });
        socket.send({ type: "gateway.devices", request: { op: "list" } });
        timer = setInterval(() => socket.send({ type: "gateway.keepalive" }), 20000);
      })
      .catch(() => {
        if (!stop.signal.aborted) setError("Could not open Devices. Check the connection and update ZLI Desktop.");
      });
    return () => {
      stop.abort();
      clearInterval(timer);
      background.remove();
    };
  }, [link, close]);

  function button(button: MobileButton) {
    if (selected) send({ op: "input", input: { deviceId: selected, type: "button", button } });
  }
  const back = () => (full ? setFull(false) : selected ? select() : close());
  return (
    <Modal
      visible
      statusBarTranslucent
      navigationBarTranslucent
      onRequestClose={back}
      supportedOrientations={["portrait", "landscape"]}
    >
      <KeyboardAvoidingView
        behavior={Platform.OS === "ios" ? "padding" : "height"}
        style={{
          flex: 1,
          backgroundColor: palette.canvas,
          paddingBottom: insets.bottom,
          paddingTop: full ? insets.top : 0,
          paddingLeft: insets.left,
          paddingRight: insets.right,
        }}
      >
        {!full && (
          <Header
            title={device?.name ?? "Devices"}
            onBack={back}
            subtitle={
              device ? `${mode} · ${driving ? "You control" : (device.lease?.ownerLabel ?? "Viewing")}` : undefined
            }
            actions={
              device ? (
                <Button label="Full screen" onPress={() => setFull(true)} />
              ) : (
                <Button
                  label="Refresh"
                  disabled={!devices || !!busy}
                  onPress={() => {
                    setError(undefined);
                    setBusy("refresh");
                    send({ op: "list" });
                  }}
                />
              )
            }
          />
        )}
        {error && <Notice tone="error" message={error} />}
        {!device ? (
          <ScrollView contentContainerStyle={{ padding: space.lg, gap: space.md }}>
            {!devices && !error && (
              <Text style={{ ...type.body, color: palette.text }}>
                Allow device access on your desktop to continue.
              </Text>
            )}
            {devices?.length === 0 && (
              <Text style={{ ...type.body, color: palette.text }}>
                Create an Android emulator or iOS simulator in ZLI Desktop, then refresh.
              </Text>
            )}
            {devices?.map((d) => (
              <View
                key={d.deviceId}
                style={{
                  flexDirection: "row",
                  alignItems: "center",
                  padding: space.md,
                  gap: space.sm,
                  backgroundColor: palette.surface,
                  borderRadius: radius.md,
                }}
              >
                <View style={{ flex: 1 }}>
                  <Text style={{ ...type.headline, color: palette.text }}>{d.name}</Text>
                  <Text style={{ ...type.meta, color: palette.muted }}>
                    {d.platform === "android" ? "Android" : "iOS"} · {d.state}
                    {d.lease ? ` · ${d.lease.ownerLabel}` : ""}
                  </Text>
                </View>
                <Button
                  label={d.state === "shutdown" ? "Boot" : "View"}
                  disabled={!!busy || !(d.state === "shutdown" || d.state === "online")}
                  busy={busy === d.deviceId}
                  onPress={() => {
                    if (d.state === "online") select(d.deviceId);
                    else {
                      setBusy(d.deviceId);
                      send({ op: "boot", deviceId: d.deviceId });
                    }
                  }}
                />
              </View>
            ))}
          </ScrollView>
        ) : (
          <>
            <WebView<unknown>
              ref={player}
              key={device.deviceId}
              source={devicePlayer}
              scrollEnabled={false}
              style={{ backgroundColor: palette.canvas }}
              onMessage={({ nativeEvent }) => {
                const data = JSON.parse(nativeEvent.data);
                const deviceId = device.deviceId;
                if (data === "ready") send({ op: "watch", deviceId });
                else if (data === "drawn") setMode((old) => (old === "Screenshots" ? old : "Live"));
                else if (data === "stills") send({ op: "stills", deviceId });
                else if (driving && typeof data === "object")
                  send({ op: "input", input: { deviceId, type: "touch", action: data.action, x: data.x, y: data.y } });
              }}
            />
            {full ? (
              <View style={{ position: "absolute", right: insets.right + space.sm, top: insets.top + space.sm }}>
                <Button label="Exit" onPress={back} />
              </View>
            ) : (
              <>
                {showText && driving && (
                  <View style={{ flexDirection: "row", gap: space.sm, paddingHorizontal: space.md }}>
                    <TextInput
                      autoFocus
                      value={text}
                      maxLength={300}
                      onChangeText={setText}
                      accessibilityLabel="Device text"
                      placeholder="Type on device"
                      placeholderTextColor={palette.muted}
                      style={{ ...type.body, color: palette.text, flex: 1 }}
                    />
                    <Button
                      label="Send"
                      disabled={!text}
                      onPress={() => {
                        send({ op: "input", input: { deviceId: device.deviceId, type: "text", text } });
                        setText("");
                        setShowText(false);
                      }}
                    />
                  </View>
                )}
                <View>
                  <ScrollView
                    horizontal
                    contentContainerStyle={{ padding: space.sm, gap: space.sm }}
                    keyboardShouldPersistTaps="handled"
                  >
                    <Button
                      label={driving ? "Release" : "Take control"}
                      variant="primary"
                      onPress={() => {
                        setError(undefined);
                        send({ op: driving ? "release" : "take", deviceId: device.deviceId });
                      }}
                    />
                    {driving && (
                      <>
                        {device.platform === "android" && <Button label="Back" onPress={() => button("back")} />}
                        <Button label="Home" onPress={() => button("home")} />
                        {device.platform === "android" && <Button label="Recents" onPress={() => button("recents")} />}
                        <Button label="Type" onPress={() => setShowText(!showText)} />
                        <Button
                          label="Rotate"
                          onPress={() => send({ op: "input", input: { type: "rotate", deviceId: device.deviceId } })}
                        />
                        <Button
                          label="Shut down"
                          onPress={() =>
                            Alert.alert(`Shut down ${device.name}?`, "This stops the running app for everyone.", [
                              { text: "Cancel", style: "cancel" },
                              {
                                text: "Shut down",
                                style: "destructive",
                                onPress: () => send({ op: "shutdown", deviceId: device.deviceId }),
                              },
                            ])
                          }
                        />
                      </>
                    )}
                  </ScrollView>
                </View>
              </>
            )}
          </>
        )}
      </KeyboardAvoidingView>
    </Modal>
  );
}
