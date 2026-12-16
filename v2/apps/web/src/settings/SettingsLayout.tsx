import { type ReactNode, useId } from "react";

/*
 * The one set of building blocks every Settings page is made of:
 *   SettingsPageHeader  the page title and one line on what the page is for
 *   SettingsGroup       a titled group; its rows sit on one quiet bordered surface
 *   SettingsRow         one setting: name and description on the left, the control on the right
 * Lists of things (servers, accounts, devices, projects) go in a bare group, whose list gets the same surface.
 */

/** The title at the top of a Settings page, with an optional line under it. */
export function SettingsPageHeader({ title, children }: { title: string; children?: ReactNode }) {
  return (
    <header className="settings-page-header">
      <h3 className="settings-page-title">{title}</h3>
      {children ? <p className="settings-page-note">{children}</p> : null}
    </header>
  );
}

/** A word in running copy that jumps elsewhere in Settings, or plain text when there is nowhere to go. */
export function TextLink({ onClick, children }: { onClick?: (() => void) | undefined; children: ReactNode }) {
  if (!onClick) return <>{children}</>;
  return (
    <button type="button" className="connector-link text-link" onClick={onClick}>
      {children}
    </button>
  );
}

/** One setting: its name and what it does on the left, the control on the right. */
export function SettingsRow({
  label,
  description,
  descriptionTone,
  htmlFor,
  children,
}: {
  label: ReactNode;
  description?: ReactNode;
  descriptionTone?: "warning" | undefined;
  htmlFor?: string | undefined;
  children: ReactNode;
}) {
  return (
    <div className="setting-row">
      <div className="setting-copy">
        {htmlFor ? (
          <label className="setting-label" htmlFor={htmlFor}>
            {label}
          </label>
        ) : (
          <span className="setting-label">{label}</span>
        )}
        {description ? (
          <p className={`setting-description${descriptionTone ? ` is-${descriptionTone}` : ""}`}>{description}</p>
        ) : null}
      </div>
      <div className="setting-control">{children}</div>
    </div>
  );
}

/**
 * A titled group on a Settings page. Its children are rows on one bordered surface, unless `bare` is set: then
 * they are placed as given, for a list that brings its own rows (and gets the same surface from its class).
 * `tone="danger"` marks the group that holds actions which remove things; it goes last on the page.
 */
export function SettingsGroup({
  title,
  description,
  actions,
  tone,
  bare = false,
  label,
  className,
  children,
}: {
  title?: ReactNode;
  description?: ReactNode;
  /** Controls for the whole group, shown at the right of its title. */
  actions?: ReactNode;
  tone?: "danger" | undefined;
  bare?: boolean;
  /** The accessible name, when it should say more than the visible title (or there is none). */
  label?: string | undefined;
  className?: string | undefined;
  children: ReactNode;
}) {
  const id = useId();
  const classes = ["settings-group", tone ? `is-${tone}` : "", className ?? ""].filter(Boolean).join(" ");
  const hasHead = title !== undefined || actions !== undefined;
  return (
    <section
      className={classes}
      aria-labelledby={label === undefined && title !== undefined ? id : undefined}
      aria-label={label}
    >
      {hasHead ? (
        <div className="settings-group-head">
          {title !== undefined ? (
            <h4 id={id} className="settings-group-title">
              {title}
            </h4>
          ) : (
            <span className="settings-group-title" />
          )}
          {actions ? <div className="settings-group-actions">{actions}</div> : null}
        </div>
      ) : null}
      {description ? <p className="settings-group-note">{description}</p> : null}
      {bare ? <div className="settings-group-body">{children}</div> : <div className="setting-list">{children}</div>}
    </section>
  );
}

const ROW_SHAPES = [
  { id: "r1", title: "32%", detail: "62%" },
  { id: "r2", title: "26%", detail: "52%" },
  { id: "r3", title: "38%", detail: "58%" },
  { id: "r4", title: "28%", detail: "48%" },
] as const;

const CARD_SHAPES = [
  { id: "c1", title: "52%", detail: "86%" },
  { id: "c2", title: "44%", detail: "74%" },
  { id: "c3", title: "58%", detail: "80%" },
  { id: "c4", title: "40%", detail: "70%" },
  { id: "c5", title: "50%", detail: "84%" },
  { id: "c6", title: "46%", detail: "76%" },
] as const;

const LINE_SHAPES = [
  { id: "l1", width: "68%" },
  { id: "l2", width: "52%" },
  { id: "l3", width: "60%" },
] as const;

/**
 * Placeholder skeleton for Settings loading states: matches rows (inside a group, list, or standalone well),
 * connector/plugin card grids, or compact lines inside forms and dialogs. Keeps the loading message for screen readers.
 */
export function SettingsSkeleton({
  label,
  variant = "rows",
  surface = "group",
  count,
  icon = false,
}: {
  label: string;
  variant?: "rows" | "cards" | "lines";
  surface?: "group" | "list" | "inline";
  count?: number;
  icon?: boolean;
}) {
  if (variant === "lines") {
    const items = LINE_SHAPES.slice(0, count ?? 3);
    return (
      <div className="settings-skel-lines" role="status" aria-busy="true" aria-label={label}>
        <span className="sr-only">{label}</span>
        {items.map((item) => (
          <span
            key={item.id}
            className="skeleton settings-skel-line"
            style={{ width: item.width }}
            aria-hidden="true"
          />
        ))}
      </div>
    );
  }

  if (variant === "cards") {
    const items = CARD_SHAPES.slice(0, count ?? 6);
    return (
      <section className="settings-group settings-skel-group" role="status" aria-busy="true" aria-label={label}>
        <span className="sr-only">{label}</span>
        <div className="settings-group-head" aria-hidden="true">
          <span className="skeleton settings-skel-head" />
        </div>
        <div className="settings-group-body" aria-hidden="true">
          <div className="connector-grid">
            {items.map((item) => (
              <div key={item.id} className="connector-card settings-skel-card">
                <div className="connector-card-head">
                  <span className="skeleton settings-skel-icon" />
                  <div className="settings-skel-copy">
                    <span className="skeleton settings-skel-title" style={{ width: item.title }} />
                    <span className="skeleton settings-skel-sub" />
                  </div>
                </div>
                <span className="skeleton settings-skel-detail" style={{ width: item.detail }} />
                <span className="skeleton settings-skel-detail is-short" />
              </div>
            ))}
          </div>
        </div>
      </section>
    );
  }

  const items = ROW_SHAPES.slice(0, count ?? 3);
  const rows = items.map((item) => (
    <div key={item.id} className="settings-skel-row" aria-hidden="true">
      {icon ? <span className="skeleton settings-skel-icon" /> : null}
      <div className="settings-skel-copy">
        <span className="skeleton settings-skel-title" style={{ width: item.title }} />
        <span className="skeleton settings-skel-detail" style={{ width: item.detail }} />
      </div>
      <span className="skeleton settings-skel-control" />
    </div>
  ));

  if (surface === "inline") {
    return (
      <div className="settings-skel-inline" role="status" aria-busy="true" aria-label={label}>
        <span className="sr-only">{label}</span>
        {rows}
      </div>
    );
  }

  if (surface === "list") {
    return (
      <div className="setting-list settings-skel-list" role="status" aria-busy="true" aria-label={label}>
        <span className="sr-only">{label}</span>
        {rows}
      </div>
    );
  }

  return (
    <section className="settings-group settings-skel-group" role="status" aria-busy="true" aria-label={label}>
      <span className="sr-only">{label}</span>
      <div className="settings-group-head" aria-hidden="true">
        <span className="skeleton settings-skel-head" />
      </div>
      <div className="setting-list" aria-hidden="true">
        {rows}
      </div>
    </section>
  );
}
