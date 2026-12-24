/**
 * 响应式歌词结构 Hook：首帧同步返回（命中缓存即用模型，否则先用正则兜底），
 * 并在快速切歌防抖 + Worker 推理完成后无缝切换为小模型识别结果。
 */

import { useEffect, useMemo, useState } from "react";
import type { LyricLine, Track } from "../../types/library";
import { analyzeLyricStructure, type LyricStructure } from "./interlude";
import {
  getCachedLyricModelRoles,
  requestLyricModelRoles,
  subscribeLyricModelRoles,
} from "./metadataModelClient";
import {
  getCachedVocalCurve,
  requestTrackVocalCurve,
  subscribeVocalCurve,
} from "./vocalCurveClient";

export function useLyricStructure(
  lyrics: LyricLine[],
  currentTrack: Track | null,
  durationMs: number
): LyricStructure {
  const [modelRev, setModelRev] = useState(0);
  const [vocalRev, setVocalRev] = useState(0);

  useEffect(() => {
    return subscribeLyricModelRoles(() => {
      setModelRev((v) => v + 1);
    });
  }, []);

  useEffect(() => {
    return subscribeVocalCurve(() => {
      setVocalRev((v) => v + 1);
    });
  }, []);

  useEffect(() => {
    if (!lyrics || lyrics.length === 0) return;
    requestLyricModelRoles(lyrics, currentTrack, durationMs);
  }, [lyrics, currentTrack, durationMs]);

  useEffect(() => {
    if (!lyrics || lyrics.length === 0 || !currentTrack?.id) return;
    requestTrackVocalCurve(currentTrack.id);
  }, [lyrics, currentTrack?.id]);

  return useMemo(() => {
    const modelRoles = getCachedLyricModelRoles(lyrics, currentTrack, durationMs);
    const vocalCurve = getCachedVocalCurve(currentTrack?.id);
    return analyzeLyricStructure(lyrics, durationMs, modelRoles, vocalCurve);
  }, [lyrics, currentTrack, durationMs, modelRev, vocalRev]);
}
