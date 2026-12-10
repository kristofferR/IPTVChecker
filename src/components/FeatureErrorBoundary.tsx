import {
  Component,
  type ComponentProps,
  type ComponentType,
  createElement,
  type ErrorInfo,
  type LazyExoticComponent,
  type ReactNode,
  Suspense,
} from "react";
import { t } from "../i18n";
import type { RetryableLazy } from "../lib/lazyWithRetry";
import { logger } from "../lib/logger";

// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's generic component constraint.
type AnyComponent = ComponentType<any>;

interface FeatureErrorBoundaryProps {
  children: ReactNode;
  featureName: string;
  /** Render nothing on failure (e.g. headless runtime hosts that report via store/toast). */
  silent?: boolean;
  /** Optional custom fallback; receives a retry handler that resets the boundary. */
  fallback?: ReactNode | ((retry: () => void, error: Error | null) => ReactNode);
  onError?: (error: Error) => void;
  onRetry?: () => void;
}

interface FeatureErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Local error boundary for lazily loaded UI panels and headless runtimes so a
 * rejected chunk load stays contained and supports working retry recovery.
 */
export class FeatureErrorBoundary extends Component<
  FeatureErrorBoundaryProps,
  FeatureErrorBoundaryState
> {
  constructor(props: FeatureErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, error: null };
  }

  static getDerivedStateFromError(error: Error): FeatureErrorBoundaryState {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo) {
    logger.warn(`[Lazy:${this.props.featureName}] Failed to load:`, error, errorInfo);
    this.props.onError?.(error);
  }

  private handleRetry = () => {
    this.props.onRetry?.();
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.silent) {
      return null;
    }

    if (typeof this.props.fallback === "function") {
      return this.props.fallback(this.handleRetry, this.state.error);
    }

    if (this.props.fallback !== undefined) {
      return this.props.fallback;
    }

    return (
      <div className="flex flex-1 items-center justify-center p-6 text-center text-text-secondary">
        <div className="max-w-sm space-y-3">
          <p className="text-[13px] font-medium text-text-primary">
            {t("app.errorBoundary.title")}
          </p>
          <p dir="auto" className="text-[12px] text-text-tertiary">
            {this.state.error?.message ?? t("app.errorBoundary.fallback")}
          </p>
          <button
            type="button"
            onClick={this.handleRetry}
            className="px-3 py-1.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
          >
            {t("app.errorBoundary.tryAgain")}
          </button>
        </div>
      </div>
    );
  }
}

interface LazyFeatureProps<T extends AnyComponent> {
  loader: RetryableLazy<T>;
  componentProps: ComponentProps<T>;
  featureName: string;
  suspenseFallback?: ReactNode;
  errorFallback?: ReactNode | ((retry: () => void, error: Error | null) => ReactNode);
  silent?: boolean;
  onError?: (error: Error) => void;
}

interface LazyFeatureState<T extends AnyComponent> {
  Component: LazyExoticComponent<T>;
  attempt: number;
}

/**
 * Combines `FeatureErrorBoundary`, `Suspense`, and a `RetryableLazy` loader so
 * clicking "Try again" swaps in a fresh `React.lazy` wrapper instead of
 * re-rendering a permanently rejected module promise.
 */
export class LazyFeature<T extends AnyComponent> extends Component<
  LazyFeatureProps<T>,
  LazyFeatureState<T>
> {
  constructor(props: LazyFeatureProps<T>) {
    super(props);
    this.state = {
      Component: props.loader.getComponent(),
      attempt: 0,
    };
  }

  private handleRetry = () => {
    const next = this.props.loader.reset();
    this.setState((prev) => ({ Component: next, attempt: prev.attempt + 1 }));
  };

  render() {
    const { Component: LazyComponent, attempt } = this.state;
    return (
      <FeatureErrorBoundary
        featureName={this.props.featureName}
        silent={this.props.silent}
        fallback={this.props.errorFallback}
        onError={this.props.onError}
        onRetry={this.handleRetry}
      >
        <Suspense fallback={this.props.suspenseFallback ?? null}>
          {createElement(LazyComponent, { ...this.props.componentProps, key: attempt })}
        </Suspense>
      </FeatureErrorBoundary>
    );
  }
}
