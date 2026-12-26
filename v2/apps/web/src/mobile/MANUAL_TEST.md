# ZLI Mobile manual test

Unit tests cover the Mobile panel with fake drivers. This checklist covers what only real hardware can show: emulators, USB phones, a Mac with Xcode, and the agent tool. Run it from the desktop app (`pnpm run desktop:dev` from `v2/`), with the Mobile panel open (Mod+Shift+M).

Tick each box when the expected result matches. When it does not, note the host, the device, and what happened instead.

## Windows Android emulator

Start on a Windows machine with no Android SDK, or rename `ANDROID_HOME` for the test.

### Setup, licenses, cancel and resume

- [ ] Open the Mobile panel with no SDK installed.
  Expected: one card, "Set up the Android emulator", with the list of what is missing, one primary button, and the hint about USB phones. iOS shows only as one dimmed line at the bottom: "iPhone simulators need a Mac with Xcode."
- [ ] Click "Review the install".
  Expected: the install folder, each download with its size, the total download size, and each license with its own checkbox. Install stays disabled until every license is accepted.
- [ ] Accept the licenses and click Install.
  Expected: a progress bar with bytes downloaded, the current step name, and Cancel.
- [ ] Click Cancel partway through a download.
  Expected: the install stops, a notice says it was cancelled, and the button reads "Review and try again".
- [ ] Review again and install to the end.
  Expected: setup resumes, skips what is already installed, creates the virtual device, and the panel lists it as Off.
- [ ] Close the panel during an install, then open it again.
  Expected: the progress bar is still there and still moving.

### Boot

- [ ] Click Boot on the new virtual device.
  Expected: the badge reads "Booting" with a running time, the body shows "Booting <name>, 0:05" counting up, the first-boot hint, and Cancel.
- [ ] Let a boot run past three minutes (a cold first boot, or with acceleration off).
  Expected: a second, softer note suggests checking hardware acceleration.
- [ ] Boot again and click Cancel while it is booting.
  Expected: the emulator process stops within a few seconds, the device shows as Off, and no error banner appears.
- [ ] Boot to the end.
  Expected: the screen appears, the badge reads Running, and a "Live" chip sits next to it.
- [ ] On a computer with a graphics card, run `adb -s <serial> shell dumpsys SurfaceFlinger` and find the `GLES:` line.
  Expected: it names the graphics card. Turn off "Draw Android emulators on the graphics card" in Settings > Mobile, shut down, and boot again: it names SwiftShader.

### Live video and input

- [ ] Watch the screen while an animation plays on the device.
  Expected: smooth video, no visible tearing, and the "Live" chip.
- [ ] Tap an app icon.
  Expected: the app opens. The tap lands where the pointer was.
- [ ] Drag up on the home screen.
  Expected: the app drawer follows the drag.
- [ ] Scroll with the mouse wheel over a long list (Settings works).
  Expected: wheel down moves the content up, like a desktop page. The Mobile panel itself does not scroll. Fast wheeling scrolls further.
- [ ] Click the screen, then type "hello" on the keyboard into a text field on the device.
  Expected: each letter appears in the field.
- [ ] Open "Type text", type a sentence with spaces, and press Enter.
  Expected: the whole sentence appears in the device's focused field.
- [ ] Paste more than 300 characters into "Type text" and send it.
  Expected: all of the text arrives, in order.
- [ ] Copy text on the computer, click the screen, and press Ctrl+V.
  Expected: the copied text appears once in the device's focused field.
- [ ] With the screen focused, press the arrow keys and Tab in a form.
  Expected: focus moves between fields on the device. Tab does not move focus out of the screen. Shift+Tab leaves the screen.
- [ ] Click Back, Home, and Recents.
  Expected: each does what the hardware button does.
- [ ] Click Rotate twice.
  Expected: the device turns to landscape, then back to portrait, and the screen keeps its aspect ratio.
- [ ] Open "More device buttons" (the ⋯ button at the right of the bottom bar) and press Power, Volume up, and Volume down. Use the arrow keys and Enter for one of them, and Escape to close the menu once.
  Expected: the screen turns off and on, and the volume panel appears on the device. Escape closes the menu and focus returns to the ⋯ button.

### Screenshots and zoom

- [ ] Click "Save a screenshot".
  Expected: a PNG named after the device and the time is saved, and "Saved <name>.png" shows for about three seconds, then fades.
- [ ] Open "More device buttons" and pick "Copy screenshot", then paste into an image editor or a chat.
  Expected: "Copied the screenshot." shows, and the paste is the device screen. If the clipboard refuses, the panel says so and suggests saving instead.
- [ ] Switch the toolbar's zoom between Fit and 100%, and scroll the stage with its scrollbars at 100%.
  Expected: 100% shows device pixels at their true size, with scrollbars when the screen is larger than the panel. The mouse wheel over the screen still scrolls the device. Taps land in the right place in both modes, including after scrolling the stage. Each device remembers its zoom after ZLI restarts.

### Device frame

- [ ] Look at a running phone emulator, then at a tablet emulator (for example Pixel Tablet).
  Expected: the phone sits in a dark phone body with rounded corners, a punch-hole camera, and side keys on the right edge. The tablet has a wider bezel, a camera dot in the bezel, and no cutout on the screen.
- [ ] Click Rotate.
  Expected: the body turns with the screen. The side keys move to the top edge and the camera moves to the left.
- [ ] Hover the side keys, then click Power and each volume key.
  Expected: each key shows its name, and pressing it does what the hardware key does. While an agent holds the device, the Power tooltip reads "Power. Take over first." and clicking moves focus to Take over.
- [ ] Tap near each corner of the screen and drag from the bezel onto the screen.
  Expected: taps land where the pointer was, also with the frame on. Clicks on the bezel do nothing.
- [ ] Switch to 100%.
  Expected: the screen still shows device pixels at their true size, with the body around it.
- [ ] Open "More device buttons" and turn off "Show device frame", then restart ZLI.
  Expected: the screen shows without the body, and it stays that way after the restart. Turning it back on brings the frame back.

### Pop-out window

- [ ] With a device running, click "Pop out" in the panel header.
  Expected: a window about the size of a phone opens with the device name in its title bar, the framed screen, and the bottom bar. The panel says "<name> is open in its own window." and stops showing the screen. Taps and keys in the window reach the device.
- [ ] Click "Pop out" again, or run "Pop out mobile device" from the command palette.
  Expected: the existing window comes to the front. No second window opens for the same device.
- [ ] On macOS, look at the window's title bar.
  Expected: the traffic lights sit centered in the slim bar, and dragging the bar moves the window. On Windows and Linux the window controls sit on the right and nothing overlaps them.
- [ ] Click the pin ("Keep on top"), then click into another app.
  Expected: the window stays above other windows, and the pin shows as pressed. Clicking it again lets other windows cover it.
- [ ] Click Rotate in the window.
  Expected: the window reshapes to landscape and keeps its long side, and the frame turns with the screen. Rotating back returns it to portrait.
- [ ] Move and resize the window, pin it, then quit and restart ZLI and pop the device out again.
  Expected: the window opens where you left it, at the same size, still pinned. If that spot is no longer on any screen (for example a display was unplugged), it opens centered on the main display instead.
- [ ] Click Compact window (the bottom panel icon) in the window's title bar.
  Expected: the bottom bar goes away and the window gets shorter by its height, so the device stays the same size. The button shows as pressed. Clicking it again brings the bar back and the window grows back.
- [ ] Turn on Compact window and the pin, put the window over a chat in the main window, then close and pop the device out again.
  Expected: it opens compact and pinned, where you left it. Another device's window still opens with its bottom bar.
- [ ] Move the window so only a sliver of its title bar is on screen, close it, and pop the device out again.
  Expected: it opens centered at the same size instead of at the edge where it could not be grabbed.
- [ ] Click "Bring it back" in the panel, then pop out again and close the window with its close button.
  Expected: both ways close the window and the panel shows the live screen again. "Show the window" brings the window to the front without closing it.
- [ ] While an agent holds the device, look at the pop-out window.
  Expected: the window shows the same agent banner as the panel, and Take over works from there.
- [ ] Quit ZLI with a pop-out window open.
  Expected: the window closes with ZLI and nothing keeps streaming.
- [ ] Open ZLI in a browser instead of the desktop app.
  Expected: there is no "Pop out" button and no "Pop out mobile device" command.

### Open URL, logs, and Expo

- [ ] Click "Open URL" (the globe in the bottom bar), type `localhost:<port>` for a dev server running on the computer, and press Enter.
  Expected: the page opens in the device's browser, and a short confirmation says "Forwarded localhost:<port> to the device." Typing `https://example.com` opens without the forwarding note.
- [ ] Open the Logs drawer under the bottom bar. Type a word in Filter and an app's package name, then press Enter. Turn on Auto-refresh.
  Expected: matching logcat lines, newest at the bottom, refreshed every two seconds while the drawer is open. Copy all copies them and says how many. Closing and reopening ZLI's window in the same session keeps the drawer open.
- [ ] While an agent holds the device, open the Logs drawer and click Refresh.
  Expected: the drawer asks you to take over, and focus moves to Take over.
- [ ] Start an Expo app with `npx expo start` in a ZLI terminal of the current worktree, with an emulator running.
  Expected: once Expo prints "Web is waiting on http://localhost:8081" (or, with `--localhost`, "Metro waiting on exp://127.0.0.1:8081"), a banner says "Expo is running on localhost:8081." and offers "Open on <device name>". Clicking it opens the app in Expo Go and says it forwarded localhost:8081. Nothing opens without the click.
- [ ] Dismiss the Expo banner with its close button, then switch panels and come back.
  Expected: the banner stays hidden for the rest of the session and returns after ZLI restarts. It also hides while the device is off, and its button sends you to Take over while an agent holds the device.
- [ ] Start Metro with `npx react-native start` instead.
  Expected: no banner, because Metro prints no address to detect. Open `exp://localhost:8081` or the app yourself.

### Virtual device manager

- [ ] Open the device picker with an emulator running and a USB phone connected, then with only one device.
  Expected: Emulators and Phones headings, each device with its Android version and state, and "New virtual device" last. The picker shows with one device too. With no devices it reads "No devices" and does not open.
- [ ] Open the virtual device manager from the device picker ("+ New virtual device") and from Setup.
  Expected: a "Virtual devices" section under Android with each device's system image and state, Boot for devices that are off, Delete, and "New device…". From the picker, the New device dialog opens with its Name field focused.
- [ ] In the New device dialog, pick a system image and a device profile, keep the suggested name (for example Pixel_7_API_35), and click Create.
  Expected: the image list shows only images already installed, and says so. The profile list starts with Pixel 7 and adds the Pixel profiles your avdmanager knows. After up to a minute, "Created <name>." shows, and the new device appears in the list and in the device picker as Off.
- [ ] On a Mac with Xcode, open Settings > Mobile, click "New device…", and pick iPhone simulator. Pick an iPhone model and an iOS version, keep the suggested name, and click Create.
  Expected: while the lists load, "Reading iPhone models and iOS versions from Xcode" shows. The iOS version list only offers runtimes that support the picked model. The new simulator shows in the Devices list as Off. Creating it twice with the same name shows an error next to the form.
- [ ] In Settings > Mobile, click the trash button on a simulator or emulator that is off.
  Expected: the row asks "Delete it and its data?"; "Keep it" backs out, and "Delete <name> for good" removes it. Running devices and USB phones have no trash button.
- [ ] Type a name with a space, or the name of an existing device.
  Expected: a warning under the field and a disabled Create button.
- [ ] Click Boot on the new device.
  Expected: the panel goes back to the device view and boots it.
- [ ] Click Delete on a running device, then on one that is off.
  Expected: Delete is disabled while the device runs. For the one that is off, a confirm row asks "Delete it and its data?"; "Keep it" backs out, and Delete removes it from the list and the picker.
- [ ] Use an SDK from Android Studio without the command-line tools (no avdmanager).
  Expected: the list still shows with Boot, Delete is disabled, "New device…" is gone, and a line explains that avdmanager comes with the command-line tools.

## Android USB phone

- [ ] Connect a phone with USB debugging on, before accepting the computer's key.
  Expected: the panel shows "<phone> is waiting for approval" with "Allow USB debugging on the phone, then check the prompt on its screen.", and the badge reads "Waiting for approval".
- [ ] Accept the prompt on the phone, then click Refresh.
  Expected: the phone shows as Ready under Phones in the device picker, with "Android <version> over USB". Its screen shows, and tap, swipe, wheel scroll, and typing work like the emulator. Boot, Shut down, and Disconnect do not appear.

## Android phone over Wi-Fi (Android 11 and newer)

- [ ] On the phone, turn on Developer options > Wireless debugging and tap Pair device with pairing code. In the panel, pick "Connect a phone" from the device picker.
  Expected: Setup opens at the Phones section with the Pairing address field focused.
- [ ] Enter the pairing address and the 6-digit code, leave Connect port empty, and click Pair and connect.
  Expected: the panel goes back to the device view, shows the phone with "Android <version> over Wi-Fi, ready", and a notice says "Paired and connected to <phone>." If mDNS does not find the phone, an info banner asks for the port and the Connect to an address form is filled with the phone's IP address.
- [ ] Pair again with a wrong code.
  Expected: a red banner says the phone did not accept the code and to open the pairing dialog again.
- [ ] Type an address without a port, a port over 65535, or a 5-digit code, and submit.
  Expected: a warning under the field, and nothing reaches adb.
- [ ] Click Disconnect in the toolbar.
  Expected: the stream stops, the phone leaves the list, and "Connect to an address" with the port from the Wireless debugging screen brings it back without pairing.
- [ ] Turn Wireless debugging off on the phone while it is connected, then click Refresh.
  Expected: the phone shows as Offline with the hint to check Wireless debugging and the Wi-Fi network, and a Connect again button.
## Linux Android

- [ ] Repeat setup, boot, tap, swipe, wheel scroll, type, paste, and the buttons on Linux with KVM.
  Expected: the same results as on Windows.
- [ ] Run without access to `/dev/kvm` (remove yourself from the kvm group, or test in a VM without nested virtualization).
  Expected: the acceleration warning names KVM and says what to do.

## macOS iOS simulator

- [ ] Open the panel on a Mac with Xcode.
  Expected: Setup shows Android and iOS side by side, and Xcode simulators are listed.
- [ ] Boot a simulator.
  Expected: the booting state with a running time, then the screen as screenshots, with the "Screenshots" chip. Its tooltip says screenshots come faster for a few seconds after you use the simulator.
- [ ] Tap, swipe, and type with idb installed.
  Expected: each one reaches the simulator. While dragging, a trail from the start point to the pointer shows on the screen, and the release sends a swipe.
- [ ] Press the arrow keys and Tab with the screen focused.
  Expected: the simulator receives them.
- [ ] Look at the device frame on an iPhone simulator with a Dynamic Island, then on an iPhone SE.
  Expected: the newer iPhone shows a pill-shaped cutout at the top of the screen, and the SE shows none. Only the Power key responds; the volume keys are drawn but do nothing.
- [ ] Open "More device buttons" and press Power.
  Expected: the simulator locks. The menu offers no Volume buttons, because idb cannot press them.
- [ ] Tap through a few screens, then leave the simulator alone for a few seconds.
  Expected: right after each tap the screen updates within about half a second, and for a few seconds it keeps updating about three times a second. Once idle it drops back to about once a second.
- [ ] Click Rotate the first time, before ZLI has the Accessibility permission.
  Expected: a red banner says "Allow ZLI in System Settings > Privacy & Security > Accessibility to rotate simulators." macOS may also show its own prompt. There is no Open settings button; open System Settings yourself.
- [ ] Allow ZLI (or the terminal running `pnpm run desktop:dev`) under Accessibility, and under Automation for System Events if macOS asks, then click Rotate twice.
  Expected: the Simulator app comes to the front, the simulator turns to landscape, then back to portrait, and the panel's screen follows within a second.
- [ ] Boot two simulators, open both in the Simulator app, select one in the panel, and click Rotate.
  Expected: only the selected simulator turns.
- [ ] Close the simulator's window in the Simulator app (the simulator keeps running) and click Rotate.
  Expected: the Simulator app opens the window again and the simulator turns, or the banner asks you to open it in the Simulator app.
- [ ] Experimental, off by default: quit ZLI, start it with `ZLI_MOBILE_IOS_VIDEO=1`, and open a booted simulator with idb installed.
  Expected, if it works: the chip reads "Live", motion is smooth, and taps still land. If idb cannot stream, the chip reads "Screenshots" and its tooltip includes "Live video from idb is unavailable". Note which one happened, the Xcode and idb versions, and whether the picture breaks after Rotate (the stream keeps the size it started with).
- [ ] Uninstall or rename idb, then click Refresh.
  Expected: Setup lists idb as missing with the install command. Screenshots still show; taps report that they need idb.

## Per-worktree Metro port

Use a project with at least one worktree besides the checkout, and an Android emulator or a Mac with Xcode.

- [ ] Open the project view for a worktree, then for the checkout.
  Expected: the worktree's "Metro port" row shows a port from 8100 to 8199, and the checkout shows 8081. Settings > Mobile > Worktrees lists the same ports.
- [ ] In a ZLI terminal of the worktree, run `echo $RCT_METRO_PORT $ZLI_METRO_PORT`, then start `npx expo start` with no `--port`.
  Expected: both print the worktree's port, and Expo starts on that port without asking about 8081.
- [ ] With Metro running from the worktree, look at the "Metro port" row. Then start Metro on the same port from a second worktree's folder in a plain terminal, and look at the first worktree again.
  Expected: "Running here" while it runs from this worktree. With the other worktree's Metro, "Used by <branch>", the amber banner names that branch, and the Expo banner's Open is disabled with the tooltip "Port <port> belongs to <branch>".
- [ ] On macOS, repeat the owner check. On Linux, repeat it with `lsof` removed from `PATH`.
  Expected: the same owner on macOS. On Linux the `ss` fallback finds the same owner.
- [ ] Ask an agent in the worktree to boot an emulator with `zli-mobile boot`.
  Expected: the emulator's serial matches the worktree's "Emulator port" row (for example emulator-5560). If that port is taken, it boots on any free port.
- [ ] With a development build made for 8081 on the emulator, open the worktree's URL from the Expo banner, or have the agent call `mobile_workspace` and open its URL. Then run `adb -s <serial> reverse --list`.
  Expected: the app loads the worktree's bundle, the notice says "The device's localhost:8081 now reaches port <port> too.", and the list shows `tcp:8081 tcp:<port>`.
- [ ] Repeat the open on a USB phone.
  Expected: no 8081 mapping is added for the phone.
- [ ] In a project with `expo-dev-client` and a `scheme` in `app.json`, look at "Open on a device", then open it on a device.
  Expected: "Development build" and `<scheme>://expo-development-client/?url=http%3A%2F%2Flocalhost%3A<port>`. It opens in the development build, not Expo Go. Without `expo-dev-client`, it reads "Expo Go" and `exp://localhost:<port>`. With `expo-dev-client` but no scheme, the URL starts with `exp+<slug>://`.
- [ ] Create a second worktree, note both ports, then remove or cancel the first worktree and reopen the second's project view and a new terminal there.
  Expected: the second worktree keeps its port, in the view and in `$RCT_METRO_PORT`.
- [ ] Open a worktree's URL on the emulator so the 8081 mapping is set, then hand the device to another worktree's agent or let the holder's lease lapse.
  Expected: `adb -s <serial> reverse --list` no longer lists `tcp:8081`. Opening again from the new holder re-adds it with its own port.

## Project check: Toolchain and Packages

- [ ] On a Mac with Xcode and CocoaPods, open an Expo or React Native worktree and click Project check.
  Expected: the Toolchain group lists Xcode and CocoaPods versions, and Signing says how many iPhone signing identities this Mac has. No certificate names or team ids appear.
- [ ] On Linux or Windows, open the same worktree.
  Expected: Xcode and CocoaPods say "Not checked on this computer", Signing says "iPhone: not checked on this computer.", and nothing is shown as an error because of it.
- [ ] In a real Expo project with `node_modules` installed, click Run Expo checks.
  Expected: the three exact command lines appear with Run and Cancel, and nothing runs until Run. After Run, each check shows Passed, Failed, or Timed out within about a minute, and mismatched packages from `expo install --check` are listed.
- [ ] Remove `node_modules` and click Run Expo checks, then Run.
  Expected: each check says "Not installed in this project".
- [ ] Online, type `react-native-reanimated react-native-fs` under Packages and click Check.
  Expected: answers from React Native Directory within a few seconds, and the install line uses `npx expo install` in Expo apps or the lockfile's package manager otherwise.
- [ ] Turn off the network and check a package.
  Expected: Not checked with "React Native Directory could not be reached", and Propose install is still offered.

## Agent and person handoff

- [ ] In an agent terminal, run `zli-mobile devices`, `zli-mobile tap e3`, and `zli-mobile screenshot`.
  Expected: the device list, a tap on the element with ref e3, and a saved screenshot. The panel shows the device the agent used.
- [ ] Watch the lease banner while the agent works.
  Expected: "<agent> is using this device until <time>. Take over to use it yourself." Under two minutes it counts down in minutes. Input from the panel is blocked and moves focus to Take over.
- [ ] Wait for the agent's lease to run out without touching the panel.
  Expected: the banner goes away on its own, without Refresh.
- [ ] Click Take over while the agent holds the device.
  Expected: "You have control." The agent's next command is refused with a message that the person took over.
- [ ] Click "Hand back to agents".
  Expected: the banner goes away and the agent can drive the device again.

## Failure paths

- [ ] No SDK at all.
  Expected: the single "Set up the Android emulator" card. Nothing points to Android Studio first.
- [ ] SDK installed but no virtual devices.
  Expected: setup offers to create the virtual device, and finishes by creating it.
- [ ] SDK and virtual devices installed, adb running, but no device listed (for example, kill the adb server and block it).
  Expected: "No devices found" with Refresh, and a secondary line about ANDROID_HOME.
- [ ] Hardware acceleration off: turn off Hyper-V and Windows Hypervisor Platform (WHPX) on Windows.
  Expected: the acceleration warning in Setup and above the device, and a boot that either fails with the emulator's reason or runs slowly with the three-minute note.
- [ ] scrcpy cannot start (block the scrcpy server download, or delete it while offline).
  Expected: the screen falls back to screenshots, the chip reads "Screenshots", and its tooltip gives the reason.
- [ ] WebCodecs unavailable (run with `--disable-features=WebCodecs`, or force a decode error).
  Expected: the panel polls screenshots itself, the note under the screen says the video could not be decoded, and input keeps working.

## Crash watch and build brief

Crash watch reads a device's log only while an agent holds the device or a window shows it. It is on by default, under Settings > Mobile > Crash watch.

- [ ] Android: install an app that throws from a button (for example `throw IllegalStateException("test")` in a click handler), open it in the panel, and tap the button.
  Expected: within about two seconds a red banner reads "<package> crashed: IllegalStateException: test". Show details lists the frames and the log lines before the crash.
- [ ] Crash it again the same way.
  Expected: the same banner gains "×2". No second banner appears.
- [ ] Let an agent drive the device, crash the app, then have the agent run any other zli-mobile tool.
  Expected: that result ends with "The app crashed … ago: … Call mobile_crashes for the stack." The result after it has no notice. mobile_crashes returns the title, the frames, and "Last N log lines:".
- [ ] Native crash: crash a native library, for example with a null dereference in a JNI call.
  Expected: one banner with "Fatal signal 11 (SIGSEGV)". Once the tombstone is written, Show details lists `#00 pc …` frames.
- [ ] ANR: block the main thread for more than 5 seconds and tap the screen.
  Expected: a banner "<package> crashed: ANR in <package>: Input dispatching timed out…".
- [ ] iOS simulator (macOS): raise an uncaught `NSException` in the app.
  Expected: a banner with the exception name and reason.
- [ ] Turn off Watch for crashes, then crash the app.
  Expected: no banner, and ZLI's `adb logcat -v threadtime -T 1` process for the device is gone.
- [ ] Close the Mobile panel and wait two minutes with no agent on the device.
  Expected: ZLI's `logcat` process for that device stops.
- [ ] Rename adb while a device runs, then reopen the panel.
  Expected: the desktop log says once that ZLI could not read the device's log. Nothing else changes.
- [ ] Project check > Build failure: paste the end of a real failed `./gradlew assembleDebug` or `xcodebuild` log and click Explain.
  Expected: the class badge, the first real error line rather than the final `FAILURE:` line, Show context with 20 lines on each side, and Send to agent, which sends the brief to the worktree's chat agent.
- [ ] From an agent, call mobile_build_brief with `logPath` set to a log in the temp folder, then to a file outside the worktree such as `~/.ssh/config`.
  Expected: the first returns the brief. The second is refused with "ZLI reads build logs only from this worktree or the temp folder."
