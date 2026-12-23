import type { UsageReport } from "@zli-v2/contracts";

import { formatTokens } from "./usage.js";
import { formatAge, formatUsd, shortDate, totalTokens, USAGE_OLD_MS, useSecondClock } from "./usageReport.js";

/** Use so far today, with this week and this month beside it, and how fresh the numbers are. */
export function UsageNow({ report }: { report: UsageReport }) {
  const { glance } = report;
  if (!glance) return null;
  const periods = [
    { name: "Today", period: glance.today, note: undefined },
    { name: "This week", period: glance.week, note: `since ${shortDate(glance.week.from)}` },
    { name: "This month", period: glance.month, note: `since ${shortDate(glance.month.from)}` },
  ];
  return (
    <section className="usage-report-section usage-now-section" aria-label="Use so far">
      <dl className="usage-now">
        {periods.map(({ name, period, note }) => (
          <div key={name} className="usage-now-period">
            <dt>
              {name}
              {note ? <small> {note}</small> : null}
            </dt>
            <dd>
              <span className="usage-now-cost">{formatUsd(period.costUsd)}</span>
              <span className="usage-now-tokens">
                {formatTokens(totalTokens(period.tokens))} tokens, {period.requests.toLocaleString("en-US")} requests
              </span>
              {period.unpricedTokens > 0 ? (
                <span className="usage-now-tokens">{formatTokens(period.unpricedTokens)} tokens without a price</span>
              ) : null}
            </dd>
          </div>
        ))}
      </dl>
      <Freshness checkedAt={report.generatedAt} lastRequestAt={report.lastRequestAt} />
    </section>
  );
}

/** When the logs were last checked. A page that stopped hearing back says so instead of looking current. */
function Freshness({ checkedAt, lastRequestAt }: { checkedAt: string; lastRequestAt: string | undefined }) {
  const now = useSecondClock();
  const old = now - Date.parse(checkedAt) > USAGE_OLD_MS;
  const checked = formatAge(checkedAt, now);
  const latest = formatAge(lastRequestAt, now);
  return (
    <p className={`usage-report-note usage-now-fresh${old ? " is-old" : ""}`}>
      {old ? `Not updating. Last checked ${checked}.` : `Checked ${checked}.`}
      {latest ? ` Newest request ${latest}.` : ""} Cost is an estimate at API list prices.
    </p>
  );
}
