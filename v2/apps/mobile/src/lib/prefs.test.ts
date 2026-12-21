import { describe, expect, it } from "vitest";

import { alertWanted, DEFAULT_PREFS, glassTabBar, parsePrefs, resolveTheme } from "./prefs.js";

describe("parsePrefs", () => {
  it("starts private, including upgrades and invalid values, and restores explicit choices", () => {
    for (const raw of [null, "{}", '{"notificationContent":true}', '{"notificationContent":"full"}']) {
      expect(parsePrefs(raw).notificationContent).toBe("private");
    }
    for (const notificationContent of ["private", "detailed", "off"]) {
      expect(parsePrefs(JSON.stringify({ notificationContent })).notificationContent).toBe(notificationContent);
    }
  });

  it("keeps the defaults when nothing is stored or it does not parse", () => {
    expect(parsePrefs(null)).toEqual(DEFAULT_PREFS);
    expect(parsePrefs("not json")).toEqual(DEFAULT_PREFS);
  });

  it("reads known values and drops unknown ones", () => {
    expect(
      parsePrefs(
        JSON.stringify({
          theme: "tide",
          darkTheme: "midnight",
          whileWorking: "steer",
          chatText: "large",
          steps: "open",
          homeView: "recent",
          compactList: true,
          collapsedProjects: ["p1", 7, "p1"],
          pinnedProjects: ["p2", "", "p2"],
          projectOrder: ["p2", "p1", 9],
          doneThreads: ["t1", "t2", "t1"],
        }),
      ),
    ).toEqual({
      ...DEFAULT_PREFS,
      theme: "tide",
      darkTheme: "midnight",
      whileWorking: "steer",
      chatText: "large",
      steps: "open",
      homeView: "recent",
      compactList: true,
      collapsedProjects: ["p1"],
      pinnedProjects: ["p2"],
      projectOrder: ["p2", "p1"],
      doneThreads: ["t1", "t2"],
    });
    expect(
      parsePrefs(JSON.stringify({ theme: "neon", whileWorking: 3, chatText: "huge", darkTheme: "light" })),
    ).toEqual(DEFAULT_PREFS);
  });

  it("keeps what an older version stored and fills in the rest", () => {
    expect(parsePrefs(JSON.stringify({ theme: "dark", whileWorking: "steer" }))).toEqual({
      ...DEFAULT_PREFS,
      theme: "dark",
      whileWorking: "steer",
    });
  });
});

describe("resolveTheme", () => {
  it("follows the phone in System, using the chosen dark theme at night", () => {
    expect(resolveTheme({ theme: "system", darkTheme: "tide" }, "dark")).toBe("tide");
    expect(resolveTheme({ theme: "system", darkTheme: "tide" }, "light")).toBe("light");
  });

  it("keeps a picked theme whatever the phone does", () => {
    expect(resolveTheme({ theme: "midnight", darkTheme: "dark" }, "light")).toBe("midnight");
  });
});

describe("alerts and new chats", () => {
  it("keeps only valid alert switches and new chat picks", () => {
    const prefs = parsePrefs(
      JSON.stringify({
        alerts: { needsYou: false, finished: "yes" },
        newChat: { provider: "codex", model: "gpt-5.5", permissionMode: "supervised" },
      }),
    );
    expect(prefs.alerts).toEqual({ needsYou: false, finished: true, failed: true });
    expect(prefs.newChat).toEqual({ provider: "codex", model: "gpt-5.5", permissionMode: "supervised" });
    expect(parsePrefs(JSON.stringify({ newChat: { model: "x", permissionMode: "root" } })).newChat).toEqual({
      permissionMode: "full-access",
    });
  });

  it("matches each alert to its switch", () => {
    const alerts = { needsYou: false, finished: true, failed: false };
    expect(alertWanted("approval", alerts)).toBe(false);
    expect(alertWanted("question", alerts)).toBe(false);
    expect(alertWanted("finished", alerts)).toBe(true);
    expect(alertWanted("stopped", alerts)).toBe(false);
  });
});

describe("tab bar", () => {
  it("is glass on iOS and solid on Android unless the person picks", () => {
    expect(glassTabBar("default", "ios")).toBe(true);
    expect(glassTabBar("default", "android")).toBe(false);
    expect(glassTabBar("glass", "android")).toBe(true);
    expect(glassTabBar("standard", "ios")).toBe(false);
    expect(parsePrefs(JSON.stringify({ tabBar: "neon" })).tabBar).toBe("default");
  });
});
