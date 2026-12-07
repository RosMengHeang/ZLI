import { Component, type ErrorInfo, type ReactNode } from "react";
import { View } from "react-native";

import { EmptyState } from "./components.js";

type ErrorBoundaryProps = {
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
    // Captured in state so the user can recover without restarting the app.
  }

  private readonly reset = () => {
    this.setState({ error: undefined });
  };

  override render(): ReactNode {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <View style={{ flex: 1 }}>
        <EmptyState
          title="Something went wrong"
          message={error.message || "An unexpected display error occurred."}
          action={{ label: "Try again", onPress: this.reset }}
        />
      </View>
    );
  }
}
