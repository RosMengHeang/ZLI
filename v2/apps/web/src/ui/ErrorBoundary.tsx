import { Component, type ErrorInfo, type ReactNode } from "react";

import { openGitHubBugReport } from "./CrashReportDialog.js";

type ErrorBoundaryProps = {
  /** Short name of the section shown in the fallback heading. */
  label?: string;
  children: ReactNode;
};

type ErrorBoundaryState = {
  error: Error | undefined;
};

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  override state: ErrorBoundaryState = { error: undefined };

  static getDerivedStateFromError(error: unknown): ErrorBoundaryState {
    return { error: error instanceof Error ? error : new Error(String(error)) };
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // Error is captured in state and displayed to the user with a retry control.
  }

  private readonly reset = () => {
    const message = this.state.error?.message ?? "";
    if (/Failed to fetch dynamically imported module|Loading chunk|Importing a module script failed/iu.test(message)) {
      window.location.reload();
      return;
    }
    this.setState({ error: undefined });
  };

  private readonly reportIssue = () => {
    if (!this.state.error) return;
    void openGitHubBugReport(this.props.label ?? "Workspace", this.state.error);
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    const title = this.props.label ? `${this.props.label} ran into a problem` : "Something went wrong";
    return (
      <div className="zli-empty" role="alert" style={{ padding: 24 }}>
        <div className="zli-empty-title">{title}</div>
        <div className="zli-empty-body">{error.message || "An unexpected error occurred."}</div>
        <div style={{ display: "flex", gap: 8, marginTop: 12, flexWrap: "wrap", justifyContent: "center" }}>
          <button type="button" className="zli-btn zli-btn-primary" onClick={this.reset}>
            Try again
          </button>
          <button type="button" className="zli-btn" onClick={() => window.location.reload()}>
            Reload window
          </button>
          <button type="button" className="zli-btn" onClick={this.reportIssue}>
            Report on GitHub
          </button>
        </div>
      </div>
    );
  }
}
