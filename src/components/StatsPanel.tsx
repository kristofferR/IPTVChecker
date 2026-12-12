import { memo } from "react";
import { t } from "../i18n";
import { createRetryableLazy } from "../lib/lazyWithRetry";
import { useAppStore } from "../store";
import { LazyFeature } from "./FeatureErrorBoundary";
import { SFListNumber } from "./SFSymbols";

const statsPanelContentLazy = createRetryableLazy(() => import("./StatsPanelContent"));
const EMPTY_PROPS: Record<string, never> = {};

export function preloadStatsPanel(): void {
  void statsPanelContentLazy.preload();
}

function EmptyStatsBar() {
  return (
    <div className="flex items-center gap-2 px-4 py-1.5 border-t border-border-app bg-panel-subtle glass-material select-none">
      <button
        type="button"
        className="inline-flex items-center gap-1.5 px-2 py-0.5 rounded-full text-[12px] tabular-nums select-none transition-colors text-text-primary bg-btn ring-1 ring-text-secondary cursor-default"
      >
        <SFListNumber className="w-3 h-3" />
        {t("stats.total", { count: 0 })}
      </button>
    </div>
  );
}

function LoadingStatsBar() {
  return (
    <div
      className="flex items-center gap-2 px-4 py-1.5 border-t border-border-app bg-panel-subtle glass-material select-none text-[12px] text-text-secondary"
      aria-busy="true"
    >
      <SFListNumber className="w-3 h-3" />
      <span>{t("common.loading")}</span>
    </div>
  );
}

/**
 * Cold StartScreen renders only the single "Total: 0" pill so the full stats
 * bar (catch-up verdicts, Dispatcharr view, filter counts, and 9 extra SF
 * symbols) stays out of the initial startup chunk until a playlist is loaded.
 */
export const StatsPanel = memo(function StatsPanel() {
  const hasPlaylist = useAppStore((s) => s.playlist !== null);
  if (!hasPlaylist) {
    return <EmptyStatsBar />;
  }
  return (
    <LazyFeature
      loader={statsPanelContentLazy}
      componentProps={EMPTY_PROPS}
      featureName="StatsPanel"
      suspenseFallback={<LoadingStatsBar />}
      errorFallback={(retry, _err, { attempt, reload }) => (
        <div className="flex items-center justify-between gap-2 px-4 py-1.5 border-t border-border-app bg-panel-subtle glass-material select-none text-[12px] text-text-secondary">
          <span>{t("app.errorBoundary.title")}</span>
          <button
            type="button"
            onClick={attempt > 0 ? reload : retry}
            className="px-2.5 py-0.5 text-[12px] font-medium bg-blue-600 hover:bg-blue-500 text-white rounded-md transition-colors"
          >
            {attempt > 0 ? t("banners.providerDown.reload") : t("app.errorBoundary.tryAgain")}
          </button>
        </div>
      )}
    />
  );
});
