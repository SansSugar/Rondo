import { create } from "zustand";
import { LibraryState } from "./library/types";
import { createTracksSlice } from "./library/tracksSlice";
import { createPlaylistsSlice } from "./library/playlistsSlice";
import { createQueueSlice } from "./library/queueSlice";
import { createPlaybackSlice } from "./library/playbackSlice";
import { registerLibraryStoreListeners } from "./library/listeners";

export type { PlayMode, SwitchDirection, LibraryState } from "./library/types";
export { PLAY_MODE_KEY_MAP, getPlayModeLabel } from "./library/types";
export { invalidateTrackMediaCache } from "./library/runtime";

export const useLibraryStore = create<LibraryState>()((...a) => ({
  ...createTracksSlice(...a),
  ...createPlaylistsSlice(...a),
  ...createQueueSlice(...a),
  ...createPlaybackSlice(...a),
}));

registerLibraryStoreListeners(useLibraryStore);
