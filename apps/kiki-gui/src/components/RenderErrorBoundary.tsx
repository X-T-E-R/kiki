import { Component, type ErrorInfo, type ReactNode } from 'react';

interface RenderErrorBoundaryProps {
  readonly children: ReactNode;
  readonly fallback: ReactNode | ((error: Error) => ReactNode);
  readonly resetKey?: string | number;
  readonly scope?: string;
}

interface RenderErrorBoundaryState {
  readonly error: Error | null;
  readonly failedKey: string | number | undefined;
}

/**
 * Isolates a single render subtree (a Markdown block or a transcript row) so a
 * synchronous throw during AST parsing or rendering degrades only that item to
 * a readable fallback instead of unmounting the app shell. Automatically resets
 * when `resetKey` changes.
 */
export class RenderErrorBoundary extends Component<RenderErrorBoundaryProps, RenderErrorBoundaryState> {
  override state: RenderErrorBoundaryState = { error: null, failedKey: undefined };

  static getDerivedStateFromError(error: unknown): Partial<RenderErrorBoundaryState> {
    return {
      error: error instanceof Error ? error : new Error(String(error)),
    };
  }

  static getDerivedStateFromProps(
    props: RenderErrorBoundaryProps,
    state: RenderErrorBoundaryState,
  ): RenderErrorBoundaryState | null {
    if (state.error !== null && state.failedKey !== undefined && props.resetKey !== state.failedKey) {
      return { error: null, failedKey: undefined };
    }
    if (state.error !== null && state.failedKey === undefined) {
      return { error: state.error, failedKey: props.resetKey };
    }
    return null;
  }

  override componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error(`[${this.props.scope ?? 'render-boundary'}]`, error, info.componentStack);
  }

  override render(): ReactNode {
    const { error } = this.state;
    if (error === null) return this.props.children;
    const { fallback } = this.props;
    return typeof fallback === 'function' ? fallback(error) : fallback;
  }
}
