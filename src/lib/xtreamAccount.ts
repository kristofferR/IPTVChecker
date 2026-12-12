import { getFormatLocale } from "../i18n";
import { getChannelErrorReason } from "./channelResults";
import type { ChannelResult, ChannelStatus, XtreamAccountState } from "./types";

/** States in which the provider won't serve the account's channels. */
export function isUnusableAccount(state: XtreamAccountState): boolean {
  return state === "expired" || state === "disabled" || state === "rejected";
}

/** Locale date for an Xtream epoch in seconds. */
export function formatAccountDate(epochS: number): string {
  return new Date(epochS * 1000).toLocaleDateString(getFormatLocale(), {
    year: "numeric",
    month: "short",
    day: "numeric",
  });
}

const FAILED_STATUSES: ReadonlySet<ChannelStatus> = new Set([
  "dead",
  "geoblocked",
  "geoblocked_confirmed",
  "geoblocked_unconfirmed",
]);
/** HTTP checker reasons (engine/checker.rs) for a server refusing the request. */
const REFUSED_REASONS: ReadonlySet<string> = new Set(["HTTP 401", "HTTP 403"]);

type RefusedCheckRow = Pick<ChannelResult, "status" | "error_reason">;

/** How many checked channels the server refused, to tell whether an unusable
 *  account explains a scan's failures. */
export function countRefusedChannels(
  results: readonly RefusedCheckRow[] | readonly (readonly RefusedCheckRow[])[],
): {
  checked: number;
  refused: number;
} {
  let checked = 0;
  let refused = 0;
  const visit = (result: RefusedCheckRow) => {
    if (result.status === "pending" || result.status === "checking") return;
    checked += 1;
    const reason = getChannelErrorReason(result);
    if (FAILED_STATUSES.has(result.status) && reason && REFUSED_REASONS.has(reason)) refused += 1;
  };
  if (results.length > 0 && Array.isArray(results[0])) {
    const chunks = results as readonly (readonly RefusedCheckRow[])[];
    for (let c = 0; c < chunks.length; c += 1) {
      const chunk = chunks[c];
      for (let i = 0; i < chunk.length; i += 1) visit(chunk[i]);
    }
  } else {
    const flat = results as readonly RefusedCheckRow[];
    for (let i = 0; i < flat.length; i += 1) visit(flat[i]);
  }
  return { checked, refused };
}
