import { describe, expect, it } from "vitest";

import { easProjectId, registrationFor } from "./push.js";

it("only gives old desktops a usable token with detailed consent", () => {
  const token = "ExpoPushToken[test]";
  expect(registrationFor("ios", token, "private")).toEqual({
    platform: "ios",
    token: null,
    privateToken: token,
    content: "private",
  });
  expect(registrationFor("ios", token, "detailed")).toEqual({ platform: "ios", token, content: "detailed" });
  const alerts = { needsYou: true, finished: false, failed: true };
  expect(registrationFor("ios", token, "private", alerts)).toMatchObject({ privateToken: token, alerts });
  expect(registrationFor("ios", token, "detailed", alerts)).toMatchObject({ token, alerts });
  const clear = { platform: "ios", token: null, content: "off" };
  expect(registrationFor("ios", token, "off")).toEqual(clear);
  expect(registrationFor("ios", null, "detailed")).toEqual(clear);
});

describe("easProjectId", () => {
  it("prefers the build's project, then app.json", () => {
    expect(easProjectId({ extra: { eas: { projectId: "from-app" } } }, { projectId: "from-build" })).toBe("from-build");
    expect(easProjectId({ extra: { eas: { projectId: "from-app" } } }, null)).toBe("from-app");
  });

  it("finds none in a project that has not run eas init", () => {
    expect(easProjectId({ extra: {} }, undefined)).toBeUndefined();
    expect(easProjectId(null, { projectId: " " })).toBeUndefined();
    expect(easProjectId({ extra: { eas: { projectId: 42 } } }, {})).toBeUndefined();
  });
});
