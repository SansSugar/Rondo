import React from "react";

/** 快捷键键帽组件：方向键渲染矢量化箭头，其余键名直接展示标准石英键帽。 */
export const HotkeyKeyCap: React.FC<{ keyName: string }> = ({ keyName }) => {
  const trimmed = keyName.trim();
  const iconProps = { width: 12, height: 12, strokeWidth: 2.1, className: "shrink-0" };

  if (trimmed === "Left") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="m12 19-7-7 7-7" />
          <path d="M19 12H5" />
        </svg>
      </kbd>
    );
  }
  if (trimmed === "Right") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="M5 12h14" />
          <path d="m12 5 7 7-7 7" />
        </svg>
      </kbd>
    );
  }
  if (trimmed === "Up") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="m5 12 7-7 7 7" />
          <path d="M12 19V5" />
        </svg>
      </kbd>
    );
  }
  if (trimmed === "Down") {
    return (
      <kbd className="quartz-kbd">
        <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeLinecap="round" strokeLinejoin="round" {...iconProps}>
          <path d="M12 5v14" />
          <path d="m19 12-7 7-7-7" />
        </svg>
      </kbd>
    );
  }
  return <kbd className="quartz-kbd">{trimmed}</kbd>;
};
