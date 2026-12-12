import { X } from "lucide-react";
import { lazy, Suspense, useEffect, useMemo, useState } from "react";
import type { ResultChunks } from "../hooks/useScan.helpers";
import { formatCount, isolateLtr, t } from "../i18n";
import {
  type DownAccount,
  dispatcharrTarget,
  getDispatcharrView,
  readAccountServers,
  saveAccountServers,
} from "../lib/dispatcharr";
import { errorToString } from "../lib/errors";
import { logger } from "../lib/logger";
import { normalizeXtreamServer } from "../lib/savedPlaylists";
import { isScanActive } from "../lib/scanState";
import {
  dispatcharrAccountServer,
  dispatcharrRefreshAccount,
  dispatcharrSetAccountServer,
  dispatcharrTestAccountServers,
} from "../lib/tauri";
import { useAppStore } from "../store";

const getStore = () => useAppStore.getState();

const ServerTestModal = lazy(() => import("./ServerTestModal"));

/** "host:port" of a server URL, or the text itself when it doesn't parse. */
function serverHost(server: string): string {
  try {
    return new URL(server).host || server;
  } catch {
    return server;
  }
}

/** A Dispatcharr write from the banner; `note` follows its message. */
type ActionState =
  | { kind: "idle" }
  | { kind: "sending" }
  | { kind: "sent"; note: string }
  | { kind: "failed"; note: string };

/** Names a provider account whose scanned streams nearly all failed the same
 *  way. A dead server URL is the likely cause, so an Xtream Codes account
 *  can test other servers and switch to one. Also offers to refresh the
 *  account in Dispatcharr and to scan it again. */
function DispatcharrProviderDownBanner({
  account,
  onRescan,
  onReload,
  onDismiss,
}: {
  account: DownAccount;
  onRescan: (indices: number[]) => void;
  onReload: () => void;
  onDismiss: () => void;
}) {
  const playlist = useAppStore((s) => s.playlist);
  const target = useMemo(() => dispatcharrTarget(playlist), [playlist]);
  const [action, setAction] = useState<ActionState>({ kind: "idle" });
  // The Xtream server the account uses; null when it can't be switched.
  const [server, setServer] = useState<string | null>(null);
  // Servers the open server test starts from; null while closed.
  const [testing, setTesting] = useState<string | null>(null);
  useEffect(() => {
    setServer(null);
    if (!target) return;
    let cancelled = false;
    dispatcharrAccountServer(target, account.accountId)
      .then((current) => {
        if (!cancelled) setServer(current);
      })
      .catch((error: unknown) => {
        logger.warn(`[dispatcharr] account server read failed: ${errorToString(error)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [target, account.accountId]);
  const cause =
    account.error === "timeouts"
      ? t("banners.providerDown.causes.timeouts")
      : account.error === "connection errors"
        ? t("banners.providerDown.causes.connectionErrors")
        : account.error;
  const message =
    account.failed === account.scanned
      ? t("banners.providerDown.allFailed", {
          count: account.scanned,
          account: account.account,
          cause,
        })
      : t("banners.providerDown.someFailed", {
          failed: formatCount(account.failed),
          count: account.scanned,
          account: account.account,
          cause,
        });
  const handleRefresh = async () => {
    if (!target) return;
    setAction({ kind: "sending" });
    try {
      await dispatcharrRefreshAccount(target, account.accountId);
      setAction({ kind: "sent", note: t("banners.providerDown.refreshing") });
    } catch (error) {
      setAction({
        kind: "failed",
        note: t("banners.providerDown.refreshFailed", { error: errorToString(error) }),
      });
    }
  };
  const switchServer = async (current: string, next: string) => {
    if (!target) return;
    setAction({ kind: "sending" });
    try {
      const stored = await dispatcharrSetAccountServer(target, account.accountId, next, current);
      setServer(stored);
      setAction({
        kind: "sent",
        note: t("banners.providerDown.switched", { server: isolateLtr(serverHost(stored)) }),
      });
    } catch (error) {
      setAction({
        kind: "failed",
        note: t("banners.providerDown.switchFailed", { error: errorToString(error) }),
      });
    }
  };
  const handleSelectServer = (next: string) => {
    if (!server || normalizeXtreamServer(next) === normalizeXtreamServer(server)) {
      setTesting(null);
      return;
    }
    const confirmed = window.confirm(
      t("banners.providerDown.confirmSwitch", {
        account: account.account,
        server: isolateLtr(serverHost(next)),
      }),
    );
    if (!confirmed) return;
    setTesting(null);
    void switchServer(server, next);
  };
  /** Opens the test with the account's server first, then the others tested
   *  before. */
  const openServerTest = () => {
    if (!target || !server) return;
    const key = normalizeXtreamServer(server);
    const others = readAccountServers(target, account.accountId).filter(
      (entry) => normalizeXtreamServer(entry) !== key,
    );
    setTesting([server, ...others].join("\n"));
  };
  const handleRescan = () => {
    const { resultChunks, dispatcharrOrders } = getStore();
    const view = getDispatcharrView(resultChunks, dispatcharrOrders);
    const indices =
      view?.channels.flatMap((channel) =>
        channel.streams
          .filter((entry) => entry.ref.accountId === account.accountId)
          .map((entry) => entry.result.index),
      ) ?? [];
    if (indices.length > 0) onRescan(indices);
  };
  const busy = action.kind === "sending" || action.kind === "sent";
  const buttonClass =
    "inline-flex shrink-0 items-center px-2.5 py-1 rounded-md border border-amber-400/30 hover:bg-amber-500/15 transition-colors disabled:opacity-50";
  return (
    <div className="flex items-center gap-2 px-4 py-2 bg-amber-500/10 border-b border-amber-500/20 text-amber-400 text-[13px]">
      <span className="flex-1 min-w-0">
        {message}
        {(action.kind === "sent" || action.kind === "failed") && ` ${action.note}`}
      </span>
      {server && (
        <button type="button" disabled={busy} onClick={openServerTest} className={buttonClass}>
          {t("banners.providerDown.testServers")}
        </button>
      )}
      <button
        type="button"
        disabled={busy}
        onClick={() => void handleRefresh()}
        className={buttonClass}
      >
        {t("banners.providerDown.refresh")}
      </button>
      {action.kind === "sent" ? (
        <button type="button" onClick={onReload} className={buttonClass}>
          {t("banners.providerDown.reload")}
        </button>
      ) : (
        <button type="button" onClick={handleRescan} className={buttonClass}>
          {t("banners.providerDown.rescan")}
        </button>
      )}
      <button
        onClick={onDismiss}
        className="p-1 hover:bg-amber-500/20 rounded transition-colors"
        type="button"
        aria-label={t("banners.providerDown.dismiss", { account: account.account })}
      >
        <X className="w-4 h-4" />
      </button>
      {testing !== null && server && target && (
        <Suspense fallback={null}>
          <ServerTestModal
            eyebrow={account.account}
            initialServersText={testing}
            currentServer={server}
            runTest={(servers) => {
              saveAccountServers(target, account.accountId, servers);
              return dispatcharrTestAccountServers(target, account.accountId, servers);
            }}
            selectHint={t("sources.serverTest.switchHint", { account: account.account })}
            onSelectServer={handleSelectServer}
            onClose={() => setTesting(null)}
          />
        </Suspense>
      )}
    </div>
  );
}

export default function DispatcharrProviderDownBanners({
  onRescan,
  onReload,
}: {
  onRescan: (indices: number[]) => void;
  onReload: () => void;
}) {
  // Gate resultChunks/orders subscriptions while scanning: this banner renders
  // null during scans, so subscribing unconditionally would recompute on every flush.
  const resultChunks = useAppStore((s) => (isScanActive(s.scanState) ? null : s.resultChunks));
  const orders = useAppStore((s) => (isScanActive(s.scanState) ? null : s.dispatcharrOrders));
  const view = useMemo(
    () => (resultChunks && orders ? getDispatcharrView(resultChunks, orders) : null),
    [resultChunks, orders],
  );
  // Dismissed for this set of results; a new scan brings a notice back.
  const [dismissed, setDismissed] = useState<{ results: ResultChunks | null; ids: number[] }>({
    results: null,
    ids: [],
  });
  if (!resultChunks || !view) return null;
  const hidden = dismissed.results === resultChunks ? dismissed.ids : [];
  return view.downAccounts
    .filter((account) => !hidden.includes(account.accountId))
    .map((account) => (
      <DispatcharrProviderDownBanner
        key={account.accountId}
        account={account}
        onRescan={onRescan}
        onReload={onReload}
        onDismiss={() =>
          setDismissed({ results: resultChunks, ids: [...hidden, account.accountId] })
        }
      />
    ));
}
