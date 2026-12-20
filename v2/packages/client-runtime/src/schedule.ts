const DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];

function wholeNumber(text: string, max: number): number | undefined {
  return /^\d{1,2}$/u.test(text) && Number(text) <= max ? Number(text) : undefined;
}

function daysLabel(field: string): string | undefined {
  if (field === "*") return "Every day";
  if (field === "1-5") return "Weekdays";
  if (field === "0,6" || field === "6,0" || field === "6,7") return "Weekends";
  // Cron counts Sunday as both 0 and 7.
  const days = field.split(",").map((day) => DAYS[(wholeNumber(day, 7) ?? Number.NaN) % 7]);
  if (days.some((day) => day === undefined)) return undefined;
  return days.length === 1 ? days[0] : `${days.slice(0, -1).join(", ")} and ${days.at(-1)}`;
}

/**
 * A five-field cron line in words, such as "Weekdays at 9:00". A line these words do not cover comes back as it is, since
 * a wrong description is worse than a raw one.
 */
export function scheduleLabel(cron: string): string {
  const raw = `On schedule ${cron.trim()}`;
  const fields = cron.trim().split(/\s+/u);
  const [minuteField = "", hourField = "", dayOfMonth, month, dayField = ""] = fields;
  if (fields.length !== 5 || dayOfMonth !== "*" || month !== "*") return raw;
  const days = daysLabel(dayField);
  const step = /^\*\/(\d{1,2})$/u.exec(minuteField)?.[1];
  if (step && hourField === "*" && dayField === "*" && Number(step) > 0 && 60 % Number(step) === 0) {
    return `Every ${Number(step)} minutes`;
  }
  const minute = wholeNumber(minuteField, 59);
  if (minute === undefined || !days) return raw;
  if (hourField === "*" && dayField === "*") return minute === 0 ? "Every hour" : `Every hour at ${minute} past`;
  const hour = wholeNumber(hourField, 23);
  return hour === undefined ? raw : `${days} at ${hour}:${String(minute).padStart(2, "0")}`;
}
