import React, { useEffect, useRef, useState } from "react";
import { useLibraryStore } from "../../stores/useLibraryStore";
import { useTranslation } from "../../i18n";

const SEARCH_DEBOUNCE_MS = 80;

/**
 * 音乐库顶栏右侧控件：歌曲/专辑/歌手检索输入框。
 */
export const LibraryHeaderControls: React.FC = () => {
  const searchQuery = useLibraryStore((s) => s.searchQuery);
  const setSearchQuery = useLibraryStore((s) => s.setSearchQuery);
  const { t } = useTranslation();

  const [inputValue, setInputValue] = useState(searchQuery);
  const debounceTimerRef = useRef<number | null>(null);
  const lastPushedQueryRef = useRef<string>(searchQuery);

  useEffect(() => {
    if (searchQuery !== lastPushedQueryRef.current) {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
        debounceTimerRef.current = null;
      }
      lastPushedQueryRef.current = searchQuery;
      setInputValue(searchQuery);
    }
  }, [searchQuery]);

  useEffect(() => {
    return () => {
      if (debounceTimerRef.current !== null) {
        window.clearTimeout(debounceTimerRef.current);
      }
    };
  }, []);

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const nextVal = e.target.value;
    setInputValue(nextVal);
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
    }
    debounceTimerRef.current = window.setTimeout(() => {
      debounceTimerRef.current = null;
      lastPushedQueryRef.current = nextVal;
      setSearchQuery(nextVal);
    }, SEARCH_DEBOUNCE_MS);
  };

  const handleClear = () => {
    if (debounceTimerRef.current !== null) {
      window.clearTimeout(debounceTimerRef.current);
      debounceTimerRef.current = null;
    }
    setInputValue("");
    lastPushedQueryRef.current = "";
    setSearchQuery("");
  };

  return (
    <div className="flex items-center shrink-0">
      <div className="relative w-[180px] flex items-center">
        <input
          type="text"
          placeholder={t("library.searchPlaceholder")}
          value={inputValue}
          onChange={handleChange}
          className="quartz-input w-full h-[30px] pl-8 pr-7 text-xs rounded-full"
        />
        <svg
          width="13"
          height="13"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2.0"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-slate-400 dark:text-[#64748B] absolute left-3 top-1/2 -translate-y-1/2 pointer-events-none"
        >
          <circle cx="11" cy="11" r="8" />
          <line x1="21" y1="21" x2="16.65" y2="16.65" />
        </svg>
        {inputValue && (
          <button
            type="button"
            onClick={handleClear}
            className="quartz-hover-surface quartz-hover-subtle absolute right-2 top-1/2 -translate-y-1/2 w-4 h-4 rounded-full flex items-center justify-center text-slate-400 dark:text-[#64748B] hover:text-slate-700 dark:hover:text-[#F1F5F9] transition-colors"
            title={t("common.clearSearch")}
          >
            <svg
              width="10"
              height="10"
              viewBox="0 0 24 24"
              fill="none"
              stroke="currentColor"
              strokeWidth="2.2"
              strokeLinecap="round"
              strokeLinejoin="round"
              className="relative z-10"
            >
              <line x1="18" y1="6" x2="6" y2="18" />
              <line x1="6" y1="6" x2="18" y2="18" />
            </svg>
          </button>
        )}
      </div>
    </div>
  );
};
