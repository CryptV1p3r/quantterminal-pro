import { Component, type ReactNode } from 'react';

interface Props {
  /** What stops being shown, as the message names it. */
  what: string;
  children: ReactNode;
}

/** Keeps an error in one part of the page from taking down the rest: the charts and the orders stay. Give it a new `key` to try again. */
export class ErrorBoundary extends Component<Props, { error: string | null }> {
  override state: { error: string | null } = { error: null };

  static getDerivedStateFromError(error: unknown): { error: string } {
    return { error: error instanceof Error ? error.message : String(error) };
  }

  override render(): ReactNode {
    if (this.state.error === null) return this.props.children;
    return (
      <div role="alert" data-testid="error-boundary" className="rounded border border-down/60 p-2 text-xs text-down">
        This {this.props.what} could not be shown: {this.state.error}
      </div>
    );
  }
}
