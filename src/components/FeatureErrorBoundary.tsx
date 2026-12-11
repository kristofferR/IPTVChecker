import {
  Component,
  type ComponentProps,
  type ComponentType,
  createElement,
  type ErrorInfo,
  type LazyExoticComponent,
  type ReactNode,
  Suspense,
  useCallback,
  useState,
} from "react";
import { t } from "../i18n";
import type { RetryableLazy } from "../lib/lazyWithRetry";
import { logger } from "../lib/logger";

// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's generic component constraint.
type AnyComponent = ComponentType<any>;

export interface FeatureErrorRecovery {
  attempt: number;
  reload: () => void;
}

export type FeatureErrorFallback =
  | ReactNode
  | ((retry: () => void, error: Error | null, recovery: FeatureErrorRecovery) => ReactNode);

interface FeatureErrorBoundaryProps {
  children: ReactNode;
  featureName: string;
  /** Render nothing on failure (e.g. headless runtime hosts that report via store/toast). */
  silent?: boolean;
  /** Number of in-place retry attempts already performed for this feature. */
  attempt?: number;
  /** Optional custom fallback; receives retry, error, and reload recovery metadata. */
  fallback?: FeatureErrorFallback;
  onError?: (error: Error) => void;
  /** Returning `false` skips resetting boundary state (e.g. when escalating to reload). */
  onRetry?: () => boolean | undefined;
  onReload?: () => void;
}

interface FeatureErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
}

/**
 * Local error boundary for lazily loaded UI panels and headless runtimes so a
 * rejected chunk load stays contained and supports both fresh `React.lazy`
 * retry recovery and a full-page reload path for older webviews that cache
 * failed ESM URLs.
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

  private handleReload = () => {
    if (this.props.onReload) {
      this.props.onReload();
    } else {
      window.location.reload();
    }
  };

  private handleRetry = () => {
    const shouldReset = this.props.onRetry?.();
    if (shouldReset === false) return;
    this.setState({ hasError: false, error: null });
  };

  render() {
    if (!this.state.hasError) {
      return this.props.children;
    }

    if (this.props.silent) {
      return null;
    }

    const attempt = this.props.attempt ?? 0;

    if (typeof this.props.fallback === "function") {
      return this.props.fallback(this.handleRetry, this.state.error, {
        attempt,
        reload: this.handleReload,
      });
    }

    if (this.props.fallback !== undefined) {
      return this.props.fallback;
    }

    const useReload = attempt >= 1;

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
            onClick={useReload ? this.handleReload : this.handleRetry}
            className="px-3 py-1.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
          >
            {useReload ? t("banners.providerDown.reload") : t("app.errorBoundary.tryAgain")}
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
  errorFallback?: FeatureErrorFallback;
  silent?: boolean;
  onError?: (error: Error) => void;
  onReload?: () => void;
}

interface LazyFeatureState<T extends AnyComponent> {
  loader: RetryableLazy<T>;
  Component: LazyExoticComponent<T>;
  attempt: number;
}

/**
 * Combines `FeatureErrorBoundary`, `Suspense`, and a `RetryableLazy` loader so
 * the first retry swaps in a fresh `React.lazy` wrapper and a subsequent
 * failure offers full-page reload recovery for webviews that cache failed ESM
 * module URLs.
 */
export function LazyFeature<T extends AnyComponent>({
  loader,
  componentProps,
  featureName,
  suspenseFallback,
  errorFallback,
  silent,
  onError,
  onReload,
}: LazyFeatureProps<T>) {
  const [state, setState] = useState<LazyFeatureState<T>>(() => ({
    loader,
    Component: loader.getComponent(),
    attempt: 0,
  }));

  if (state.loader !== loader) {
    setState({
      loader,
      Component: loader.getComponent(),
      attempt: 0,
    });
  }

  const activeComponent = state.loader === loader ? state.Component : loader.getComponent();
  const activeAttempt = state.loader === loader ? state.attempt : 0;

  const handleReload = useCallback(() => {
    if (onReload) {
      onReload();
    } else {
      window.location.reload();
    }
  }, [onReload]);

  const handleRetry = useCallback((): boolean => {
    if (activeAttempt >= 1) {
      handleReload();
      return false;
    }
    const next = loader.reset();
    setState((prev) => ({
      loader,
      Component: next,
      attempt: prev.loader === loader ? prev.attempt + 1 : 1,
    }));
    return true;
  }, [activeAttempt, handleReload, loader]);

  return (
    <FeatureErrorBoundary
      key={featureName}
      featureName={featureName}
      silent={silent}
      attempt={activeAttempt}
      fallback={errorFallback}
      onError={onError}
      onRetry={handleRetry}
      onReload={handleReload}
    >
      <Suspense fallback={suspenseFallback ?? null}>
        {createElement(activeComponent, { ...componentProps, key: activeAttempt })}
      </Suspense>
    </FeatureErrorBoundary>
  );
}
