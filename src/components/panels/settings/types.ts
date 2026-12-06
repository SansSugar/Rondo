export type SettingsTabId = "library" | "lyrics" | "audio" | "ui" | "about";

export interface SettingsLaunchIntent {
  tab: SettingsTabId;
  expandOnlineSearch?: boolean;
  seq: number;
}

// 仿 Windows 11 设置页（EntranceNavigationTransitionInfo）实测参数：
// 旧页原地 80ms 加速淡出，新页整页从下方 112px 处以 WinUI ControlFastOutSlowIn 曲线 280ms 刚体上浮到位
export const WINUI_ENTRANCE_EASE: [number, number, number, number] = [0.1, 0.9, 0.2, 1];
export const WINUI_EXIT_EASE: [number, number, number, number] = [0.4, 0, 1, 1];
export const WINUI_PAGE_ENTER_OFFSET_Y = 112;
