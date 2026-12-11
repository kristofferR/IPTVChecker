import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { t } from "../i18n";
import { isCastSessionActive } from "../lib/cast";
import { castToDevice, discoverChromecasts, getCastStatus, stopCast } from "../lib/tauri";
import type { CastMediaRequest, CastSession, ChromecastDevice } from "../lib/types";

export interface UseChromecastResult {
  devices: ChromecastDevice[];
  discovering: boolean;
  session: CastSession | null;
  error: string | null;
  /** True once the initial native `getCastStatus()` probe has completed. */
  statusSynced?: boolean;
  /** True only while a live `cast://status` Tauri event listener is registered. */
  statusListenerActive?: boolean;
  /** Synchronous read of latest reconciled receiver occupancy (before React commits). */
  hasActiveSession?: () => boolean;
  refreshDevices: () => Promise<void>;
  cast: (device: ChromecastDevice, request: CastMediaRequest) => Promise<void>;
  stop: () => Promise<void>;
}

export interface UseChromecastDeps {
  getCastStatus?: () => Promise<CastSession | null>;
  castToDevice?: typeof castToDevice;
  stopCast?: typeof stopCast;
  listen?: typeof listen;
}

export function useChromecast(deps?: UseChromecastDeps): UseChromecastResult {
  const getCastStatusFn = deps?.getCastStatus ?? getCastStatus;
  const castToDeviceFn = deps?.castToDevice ?? castToDevice;
  const stopCastFn = deps?.stopCast ?? stopCast;
  const listenFn = deps?.listen ?? listen;
  const [devices, setDevices] = useState<ChromecastDevice[]>([]);
  const [discovering, setDiscovering] = useState(false);
  const [session, setSessionState] = useState<CastSession | null>(null);
  const sessionRef = useRef<CastSession | null>(null);
  const setSession = useCallback((next: CastSession | null) => {
    sessionRef.current = next;
    setSessionState(next);
  }, []);
  const hasActiveSession = useCallback(() => isCastSessionActive(sessionRef.current), []);
  const [error, setError] = useState<string | null>(null);
  const [statusSynced, setStatusSynced] = useState(false);
  const [statusListenerActive, setStatusListenerActive] = useState(false);
  const cancelledRef = useRef(false);
  // Monotonic observation version so a delayed initial `getCastStatus()` null
  // reply cannot overwrite a newer successful `cast()`, `stop()`, or event.
  const statusVersionRef = useRef(0);

  const refreshDevices = useCallback(async () => {
    setDiscovering(true);
    setError(null);
    try {
      const found = await discoverChromecasts();
      if (!cancelledRef.current) setDevices(found);
    } catch (err) {
      if (!cancelledRef.current) setError(String(err));
    } finally {
      if (!cancelledRef.current) setDiscovering(false);
    }
  }, []);

  const cast = useCallback(
    async (device: ChromecastDevice, request: CastMediaRequest) => {
      setError(null);
      try {
        const next = await castToDeviceFn(device, request);
        if (!cancelledRef.current) {
          statusVersionRef.current += 1;
          setSession(next);
          setStatusSynced(true);
        }
      } catch (err) {
        if (!cancelledRef.current) {
          setError(String(err));
          // A same-device redirect may fail after the backend has restored the
          // previous cast. Reconcile instead of assuming the receiver stopped.
          statusVersionRef.current += 1;
          const reconcileVersion = statusVersionRef.current;
          try {
            const current = await getCastStatusFn();
            if (!cancelledRef.current && statusVersionRef.current === reconcileVersion) {
              statusVersionRef.current += 1;
              setSession(current);
              setStatusSynced(true);
            }
          } catch {
            // Keep the last known session when status cannot be refreshed.
          }
        }
        throw err;
      }
    },
    [castToDeviceFn, getCastStatusFn, setSession],
  );

  const stop = useCallback(async () => {
    try {
      await stopCastFn();
      // Only clear locally on a successful backend stop. If the call rejects
      // (transport down, command error, …) the receiver may still be
      // playing — clearing here would lie to the rest of the UI and break
      // follow-up flows like cast-redirect that gate on isCastSessionActive.
      if (!cancelledRef.current) {
        statusVersionRef.current += 1;
        setError(null);
        setSession(null);
        setStatusSynced(true);
      }
    } catch (err) {
      if (!cancelledRef.current) setError(String(err));
      throw err;
    }
  }, [stopCastFn, setSession]);

  useEffect(() => {
    cancelledRef.current = false;
    let unlisten: UnlistenFn | null = null;
    let mounted = true;

    (async () => {
      // Register the live event listener BEFORE querying initial status so a
      // cast event arriving while `getCastStatus()` is in flight is never
      // missed and advances `statusVersionRef` to suppress any stale `null`.
      try {
        const off = await listenFn<CastSession>("cast://status", (event) => {
          if (!mounted || cancelledRef.current) return;
          statusVersionRef.current += 1;
          setStatusSynced(true);
          const next = event.payload;
          if (next.state === "stopped") {
            setSession(null);
            setError(null);
            return;
          }
          setSession(next);
          if (next.state === "error") {
            setError(next.errorMessage ?? t("cast.sessionError"));
          } else {
            // A healthy update means whatever caused a previous error has
            // recovered — drop the stale message so the menu doesn't keep
            // showing it.
            setError(null);
          }
        });
        // If cleanup ran while listen() was in flight, release the listener
        // immediately instead of leaving it orphaned on the Tauri side.
        if (!mounted) {
          off();
          return;
        }
        unlisten = off;
        setStatusListenerActive(true);
      } catch (err) {
        if (mounted && !cancelledRef.current) {
          setStatusListenerActive(false);
          setError(String(err));
        }
      }
      if (!mounted || cancelledRef.current) return;
      const probeVersion = statusVersionRef.current;
      try {
        const initial = await getCastStatusFn();
        if (mounted && !cancelledRef.current && statusVersionRef.current === probeVersion) {
          statusVersionRef.current += 1;
          setSession(initial);
          setStatusSynced(true);
        }
      } catch {
        // Keep statusSynced false when the initial probe rejects so callers
        // fail closed and retry instead of assuming no native cast is active.
      }
    })();

    return () => {
      mounted = false;
      cancelledRef.current = true;
      setStatusListenerActive(false);
      if (unlisten) unlisten();
    };
  }, [getCastStatusFn, listenFn, setSession]);

  // Memoize so consumers keyed on this object (ThumbnailPanel, CastMenu)
  // don't see a new identity on every render of the owning component.
  return useMemo(
    () => ({
      devices,
      discovering,
      session,
      error,
      statusSynced,
      statusListenerActive,
      hasActiveSession,
      refreshDevices,
      cast,
      stop,
    }),
    [
      devices,
      discovering,
      session,
      error,
      statusSynced,
      statusListenerActive,
      hasActiveSession,
      refreshDevices,
      cast,
      stop,
    ],
  );
}
