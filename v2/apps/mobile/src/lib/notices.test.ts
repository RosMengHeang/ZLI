import { expect, it } from "vitest";

import { mayShow, noticeContent, REFUSED_PRESS } from "./notices.js";

it("says in private mode that a press was not sent, with its chat, and keeps every other notice private", () => {
  const refused = noticeContent(REFUSED_PRESS, "private", "t1");
  expect(refused).toEqual({ ...REFUSED_PRESS, data: { threadId: "t1" } });
  expect(mayShow("private", { ...REFUSED_PRESS, subtitle: null })).toBe(true);

  const failed = { title: "That did not go through", body: "rm -rf build is no longer open" };
  expect(noticeContent(failed, "private", "t1")).toEqual({ title: "ZLI", body: "Open ZLI to see the update." });
  expect(mayShow("private", { ...failed, subtitle: null })).toBe(false);
  expect(noticeContent(REFUSED_PRESS, "off", "t1")).toBeUndefined();
  expect(mayShow("off", { ...REFUSED_PRESS, subtitle: null })).toBe(false);
});
