import type { ComponentType } from "react";
import { createRetryableLazy } from "../lib/lazyWithRetry";
import type { ChannelTableProps } from "./ChannelTable";

export const channelTableLazy = createRetryableLazy<ComponentType<ChannelTableProps>>(() =>
  import("./ChannelTable").then((m) => ({ default: m.ChannelTable })),
);
export const dispatcharrTableLazy = createRetryableLazy<ComponentType<ChannelTableProps>>(
  () => import("./DispatcharrTable"),
);
