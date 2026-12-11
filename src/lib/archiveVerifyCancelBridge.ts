/**
 * Tiny decoupling bridge so `ArchiveVerifyBar` loading/error fallbacks can
 * synchronously cancel an active catch-up verification run without statically
 * pulling `archiveVerifyRun` into the cold-start bundle.
 */
type CancelVerifyHandler = () => void;

let registeredCancelVerify: CancelVerifyHandler | null = null;

export function registerArchiveVerifyCancelHandler(handler: CancelVerifyHandler): () => void {
  const prev = registeredCancelVerify;
  registeredCancelVerify = handler;
  return () => {
    if (registeredCancelVerify === handler) {
      registeredCancelVerify = prev;
    }
  };
}

export function cancelArchiveVerificationBridge(): void {
  if (registeredCancelVerify) {
    registeredCancelVerify();
    return;
  }
  void import("./archiveVerifyRun").then((m) => m.cancelArchiveVerification()).catch(() => {});
}
