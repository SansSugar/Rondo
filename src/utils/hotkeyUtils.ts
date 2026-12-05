import { translate } from "../i18n";

let recordingActive = false;

/** 设置或查询当前是否处于快捷键录制状态，用于暂停窗口内快捷键分发。 */
export function setHotkeyRecordingActive(active: boolean): void {
  recordingActive = active;
}

export function isHotkeyRecordingActive(): boolean {
  return recordingActive;
}

/** 判断事件目标是否为可输入文本控件，防止打字或搜索时误触快捷键。 */
export function isEditableTarget(target: EventTarget | null): boolean {
  if (!(target instanceof HTMLElement)) return false;
  const tag = target.tagName;
  if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") {
    return true;
  }
  if (target.isContentEditable) {
    return true;
  }
  return Boolean(target.closest("[contenteditable='true']"));
}

function mapEventCodeToCanonicalKey(code: string): string | null {
  if (!code) return null;
  if (code === "Space") return "Space";
  if (code === "ArrowLeft") return "Left";
  if (code === "ArrowRight") return "Right";
  if (code === "ArrowUp") return "Up";
  if (code === "ArrowDown") return "Down";
  if (code === "Home" || code === "End" || code === "PageUp" || code === "PageDown") {
    return code;
  }
  if (code.startsWith("Key") && code.length === 4) {
    return code.slice(3).toUpperCase();
  }
  if (code.startsWith("Digit") && code.length === 6) {
    return code.slice(5);
  }
  if (/^F([1-9]|1[0-2])$/.test(code)) {
    return code;
  }
  if (code === "MediaPlayPause") return "MediaPlayPause";
  if (code === "MediaTrackNext") return "MediaNextTrack";
  if (code === "MediaTrackPrevious") return "MediaPrevTrack";
  if (code === "MediaStop") return "MediaStop";
  return null;
}

function isStandaloneFunctionOrMediaKey(key: string): boolean {
  return (
    /^F([1-9]|1[0-2])$/i.test(key) ||
    key === "MediaPlayPause" ||
    key === "MediaNextTrack" ||
    key === "MediaPrevTrack" ||
    key === "MediaStop"
  );
}

/** 将浏览器 KeyboardEvent 规范化为 `"Ctrl + Alt + Space"` 组合字符串；不支持的按键返回 `null`。 */
export function formatKeyboardEventToCombo(e: KeyboardEvent): string | null {
  if (e.isComposing || e.metaKey) return null;

  const modCodes = new Set([
    "ControlLeft",
    "ControlRight",
    "ShiftLeft",
    "ShiftRight",
    "AltLeft",
    "AltRight",
    "MetaLeft",
    "MetaRight",
  ]);
  if (modCodes.has(e.code)) return null;

  const keyName = mapEventCodeToCanonicalKey(e.code);
  if (!keyName) return null;

  const parts: string[] = [];
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  parts.push(keyName);
  return parts.join(" + ");
}

/** 判断 KeyboardEvent 是否与给定快捷键组合字符串匹配（基于 `e.code` 忽略大小写与布局差异）。 */
export function matchesHotkeyCombo(e: KeyboardEvent, combo: string): boolean {
  const trimmed = combo.trim();
  if (!trimmed || e.isComposing || e.metaKey) return false;

  let needCtrl = false;
  let needAlt = false;
  let needShift = false;
  let mainKey = "";

  for (const raw of trimmed.split("+")) {
    const part = raw.trim();
    if (!part) return false;
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control") {
      needCtrl = true;
    } else if (lower === "alt") {
      needAlt = true;
    } else if (lower === "shift") {
      needShift = true;
    } else {
      mainKey = part;
    }
  }

  if (!mainKey) return false;
  if (e.ctrlKey !== needCtrl || e.altKey !== needAlt || e.shiftKey !== needShift) {
    return false;
  }

  const eventKey = mapEventCodeToCanonicalKey(e.code);
  if (!eventKey) return false;
  return eventKey.toLowerCase() === mainKey.toLowerCase();
}

/** 校验快捷键是否适合作为 OS 系统级全局热键（普通按键必须携带修饰键）。 */
export function isValidGlobalHotkey(combo: string): boolean {
  const trimmed = combo.trim();
  if (!trimmed) return false;

  let hasMod = false;
  let mainKey = "";
  for (const raw of trimmed.split("+")) {
    const part = raw.trim();
    if (!part) return false;
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control" || lower === "alt" || lower === "shift") {
      hasMod = true;
    } else if (mainKey) {
      return false;
    } else {
      mainKey = part;
    }
  }

  if (!mainKey) return false;
  if (isStandaloneFunctionOrMediaKey(mainKey)) return true;
  return hasMod;
}

/** 格式化当前按下的修饰键为实时录制预览文本。 */
export function formatLiveModifiers(e: KeyboardEvent): string {
  const mods: string[] = [];
  if (e.ctrlKey) mods.push("Ctrl");
  if (e.altKey) mods.push("Alt");
  if (e.shiftKey) mods.push("Shift");
  return mods.join(" + ");
}

/** 检查组合键是否命中 Windows 系统常见保留键位，返回本地化风险说明。 */
export function getReservedGlobalHotkeyWarning(combo: string): string | null {
  const parts = combo
    .split("+")
    .map((part) => part.trim())
    .filter(Boolean);
  if (parts.length === 0) return null;

  let hasCtrl = false;
  let hasAlt = false;
  let hasShift = false;
  let mainKey = "";

  for (const part of parts) {
    const lower = part.toLowerCase();
    if (lower === "ctrl" || lower === "control") hasCtrl = true;
    else if (lower === "alt") hasAlt = true;
    else if (lower === "shift") hasShift = true;
    else mainKey = lower;
  }

  if (!hasCtrl && hasAlt && !hasShift && mainKey === "f4") {
    return translate("settings.ui.errReservedAltF4");
  }
  if (!hasCtrl && hasAlt && !hasShift && mainKey === "space") {
    return translate("settings.ui.errReservedAltSpace");
  }
  if (!hasCtrl && !hasAlt && !hasShift && mainKey === "f12") {
    return translate("settings.ui.errReservedF12");
  }
  return null;
}
