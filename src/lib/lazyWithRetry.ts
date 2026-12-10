import { type ComponentType, type LazyExoticComponent, lazy } from "react";

// biome-ignore lint/suspicious/noExplicitAny: matches React.lazy's generic component constraint.
type AnyComponent = ComponentType<any>;

export interface RetryableLazy<T extends AnyComponent> {
  getComponent: () => LazyExoticComponent<T>;
  /** Replaces the cached React.lazy wrapper so a failed chunk load can be retried cleanly. */
  reset: () => LazyExoticComponent<T>;
  /** Triggers the underlying import without rejecting on transient failures. */
  preload: () => Promise<void>;
}

export function createRetryableLazy<T extends AnyComponent>(
  factory: () => Promise<{ default: T }>,
): RetryableLazy<T> {
  let current = lazy(factory);
  return {
    getComponent: () => current,
    reset: () => {
      current = lazy(factory);
      return current;
    },
    preload: () =>
      factory().then(
        () => undefined,
        () => undefined,
      ),
  };
}
