import type { PlanLimitReading, PlanLimitWindow, RuntimeProjection } from "@zli-v2/contracts";
import type { CSSProperties } from "react";

import { accountLabel, USUAL_LOGIN_LABEL, useSavedAccounts } from "../accounts/accounts.js";
import { providerDisplayName } from "../agent/providers.js";
import { useAppSettings } from "../settings/appSettings.js";
import { SettingsGroup } from "../settings/SettingsLayout.js";
import { ProviderMark } from "../ui/ProviderMark.js";
import { formatAge, useSecondClock } from "../usage/usageReport.js";
import {
  formatPercent,
  isOldReading,
  LIMIT_WARN_PERCENT,
  limitKey,
  resetText,
  showsReading,
  usePlanLimits,
  visibleWindows,
  windowLabel,
  windowName,
} from "./limits.js";

/** What is left of every plan, and when each limit resets. */
export function PlansLeft({ providers }: { providers: RuntimeProjection["providers"] | undefined }) {
  const limits = usePlanLimits();
  const { agentsOff, accountsOff } = useAppSettings();
  const now = useSecondClock();
  const readings = limits.status === "loading" ? [] : limits.readings;
  const off = new Set<string>(accountsOff);
  const shown = readings.filter(
    (reading) =>
      showsReading(reading) &&
      !agentsOff.some((agent) => agent === reading.provider) &&
      !off.has(limitKey(reading.provider, reading.accountId)),
  );
  return (
    <SettingsGroup title="Left on each plan" bare>
      {limits.status === "loading" ? (
        <p className="usage-report-note" role="status">
          Asking each plan what is left…
        </p>
      ) : null}
      {limits.status === "error" ? (
        <p className="usage-report-note is-warning" role="alert">
          Plans could not be checked: {limits.message}
        </p>
      ) : null}
      {limits.status === "ready" && shown.length === 0 ? (
        <p className="usage-report-note">No signed-in agent reports a plan limit.</p>
      ) : null}
      {shown.length > 0 ? (
        <ul className="plans-left">
          {shown.map((reading) => (
            <PlanRow
              key={limitKey(reading.provider, reading.accountId)}
              reading={reading}
              name={providerDisplayName(reading.provider, providers)}
              alone={shown.filter((other) => other.provider === reading.provider).length === 1}
              now={now}
            />
          ))}
        </ul>
      ) : null}
    </SettingsGroup>
  );
}

function PlanRow({
  reading,
  name,
  alone,
  now,
}: {
  reading: PlanLimitReading;
  name: string;
  /** The agent has one login here, so its name is enough. */
  alone: boolean;
  now: number;
}) {
  const accounts = useSavedAccounts();
  const old = isOldReading(reading, now);
  const checked = formatAge(reading.checkedAt, now);
  const login = accountLabel(accounts, reading.accountId) ?? (alone ? undefined : USUAL_LOGIN_LABEL);
  return (
    <li className={`plan-left${old ? " is-old" : ""}`}>
      <div className="plan-left-head">
        <ProviderMark provider={reading.provider} size={14} />
        <span className="plan-left-name">{name}</span>
        <span className="plan-left-detail">
          {[login, reading.plan ? `${planName(reading.plan)} plan` : undefined].filter(Boolean).join(", ")}
        </span>
        <span className="plan-left-checked">
          {old && checked ? `Old numbers, checked ${checked}` : checked ? `Checked ${checked}` : "Not checked yet"}
        </span>
      </div>
      {reading.state !== "ok" && reading.message ? (
        <p className="usage-report-note is-warning">{reading.message}</p>
      ) : null}
      {visibleWindows(reading).map((window) => (
        <PlanWindow
          key={`${window.kind ?? ""}:${window.scope ?? ""}:${window.durationMinutes ?? ""}`}
          window={window}
          old={old}
          now={now}
        />
      ))}
    </li>
  );
}

/** "Max" for the "max" some providers report. */
function planName(plan: string): string {
  return plan.charAt(0).toUpperCase() + plan.slice(1);
}

/** One limit. The bar drains as the plan is used, so it says the same as the share beside it. */
function PlanWindow({ window, old, now }: { window: PlanLimitWindow; old: boolean; now: number }) {
  const reset = resetText(window, now);
  const used = Math.min(100, Math.max(0, window.usedPercent));
  // Taken from the used share as shown elsewhere, so the two always add up to 100.
  const left = reset.passed ? 100 : 100 - Number.parseInt(formatPercent(used), 10);
  const tone = old ? " is-old" : left === 0 ? " is-out" : used >= LIMIT_WARN_PERCENT ? " is-low" : "";
  return (
    <div className="plan-left-window">
      <span className="plan-left-label" title={`${windowName(window)} limit`.trim()}>
        {windowLabel(window)}
      </span>
      <span className={`plan-left-bar zli-ticks zli-ticks-sm${tone}`} style={{ "--p": `${left}%` } as CSSProperties} />
      <span className="plan-left-share">{reset.passed ? "Checking" : `${left}% left`}</span>
      <span className="plan-left-reset">{reset.clock ? `${reset.text}, at ${reset.clock}` : reset.text}</span>
    </div>
  );
}
