import { describe, expect, it } from "vitest";

import { scheduleLabel } from "./schedule.js";

describe("schedules in words", () => {
  it.each([
    ["0 9 * * 1-5", "Weekdays at 9:00"],
    ["0 18 * * 1-5", "Weekdays at 18:00"],
    ["5 9 * * *", "Every day at 9:05"],
    ["0 16 * * 5", "Fridays at 16:00"],
    ["0 8 * * 7", "Sundays at 8:00"],
    ["30 8 * * 1,3,5", "Mondays, Wednesdays and Fridays at 8:30"],
    ["0 10 * * 0,6", "Weekends at 10:00"],
    ["0 * * * *", "Every hour"],
    ["*/15 * * * *", "Every 15 minutes"],
  ])("reads %s", (cron, label) => expect(scheduleLabel(cron)).toBe(label));

  it.each([
    "0 9 1 * *",
    "0 9 * 6 *",
    "0 9-17 * * 1-5",
    "*/45 * * * *",
    "0 25 * * *",
    "0 9 * * 1-3",
    "0 * * * 1",
    "nonsense",
  ])("leaves %s as it is", (cron) => expect(scheduleLabel(cron)).toBe(`On schedule ${cron}`));
});
