/**
 * Runs an async task and always invokes `onFinally` when it settles.
 * Kept as a module helper so React components do not trigger React Compiler's
 * `TryStatement with a finalizer` bailout.
 */
export async function withFinally<T>(task: () => Promise<T>, onFinally: () => void): Promise<T> {
  try {
    return await task();
  } finally {
    onFinally();
  }
}
