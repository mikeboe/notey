import { Component, type ReactNode } from "react";
import { Button } from "@/components/ui/button";

/** Keeps a crashing panel from blanking the whole window. */
export class ErrorBoundary extends Component<{ children: ReactNode; label?: string }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error(`[${this.props.label ?? "ui"}]`, error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <div className="space-y-2 p-4 text-sm">
        <div className="font-medium text-destructive">Something went wrong{this.props.label ? ` in ${this.props.label}` : ""}.</div>
        <pre className="overflow-auto rounded bg-muted p-2 text-xs whitespace-pre-wrap">{this.state.error.message}</pre>
        <Button size="sm" variant="outline" onClick={() => this.setState({ error: null })}>
          Try again
        </Button>
      </div>
    );
  }
}
