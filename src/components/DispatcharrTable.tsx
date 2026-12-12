import {
  channelArchiveStream,
  channelPrimary,
  type DispatcharrChannelView,
  expandDispatcharrSelection,
  filterDispatcharrPrimaries,
  getDispatcharrView,
  withHiddenStreams,
} from "../lib/dispatcharr";
import { applyOrderChanges, planFix, undoChannels } from "../lib/dispatcharrEdits";
import { ChannelTable, type ChannelTableProps } from "./ChannelTable";
import { ChannelHealth, ChannelNameCell, StreamNameCell } from "./DispatcharrCells";
import { DispatcharrToast } from "./DispatcharrToast";

// Keep the idle-prefetched table independent of the Dispatcharr editor and cells.
const features = {
  channelPrimary,
  expandDispatcharrSelection,
  filterDispatcharrPrimaries,
  getDispatcharrView,
  reorder(channel: DispatcharrChannelView, visible: number[]) {
    const to = withHiddenStreams(channel, visible);
    if (to.length === 0) return;
    void applyOrderChanges([{ channelId: channel.channelId, from: channel.order, to }]);
  },
  applyOrderChanges,
  planFix,
  undoChannels,
  DispatcharrToast,
  cells: { channelArchiveStream, ChannelHealth, ChannelNameCell, StreamNameCell },
};
export type DispatcharrTableFeatures = typeof features;

export default function DispatcharrTable(props: ChannelTableProps) {
  return <ChannelTable {...props} features={features} />;
}
