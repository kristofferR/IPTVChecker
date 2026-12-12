import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "./components/ErrorBoundary";
import { initI18n } from "./i18n";
import { handleVitePreloadError } from "./lib/lazyWithRetry";
import { startMainLogBridge } from "./lib/logBridge";
import { getUiLocale } from "./lib/tauri";
import "./index.css";

// Recover once per chunk error signature if an older webview caches a failed ESM URL.
window.addEventListener("vite:preloadError", (event) => {
  handleVitePreloadError(event as Event & { payload?: unknown });
});

// Initialize MCP plugin listeners for AI agent debugging (dev builds only)
if (import.meta.env.DEV) {
  import("tauri-plugin-mcp").then(({ setupPluginListeners }) => setupPluginListeners());
}

const platformHint = navigator.platform.toUpperCase().includes("MAC")
  ? "macos"
  : navigator.platform.toUpperCase().includes("WIN")
    ? "windows"
    : "linux";
document.documentElement.dataset.platform = platformHint;
document.documentElement.dataset.theme = "system";

const windowParam = new URLSearchParams(window.location.search).get("window");
const isSettingsWindow = windowParam === "settings";
const isLogWindow = windowParam === "log";
if (!isSettingsWindow && !isLogWindow) {
  void startMainLogBridge().catch(() => {});
}
document.documentElement.dataset.window = isLogWindow
  ? "log"
  : isSettingsWindow
    ? "settings"
    : "main";

// Fetch the launch locale and load the window view module in parallel; no
// module invokes `t()` at evaluation time, and rendering stays gated on both
// so there is never a flash of untranslated text.
async function render() {
  const loadView = () =>
    isLogWindow
      ? import("./LogWindow").then((m) => m.LogWindow)
      : isSettingsWindow
        ? import("./SettingsWindow").then((m) => m.SettingsWindow)
        : import("./App").then((m) => m.default);

  const [, View] = await Promise.all([
    getUiLocale()
      .catch(() => ({ locale: "en", suggested: null, system: null }))
      .then((uiLocale) => initI18n(uiLocale)),
    loadView(),
  ]);

  createRoot(document.getElementById("root")!).render(
    <StrictMode>
      <ErrorBoundary>
        <View />
      </ErrorBoundary>
    </StrictMode>,
  );
}

void render();
