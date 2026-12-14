import React from "react";
import { motion } from "framer-motion";

/** 无封面时的 78px 中心盘标默认矢量铭牌。 */
export const VinylLabelFallbackArt: React.FC = () => (
  <motion.div
    key="no-cover-master"
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    exit={{ opacity: 0 }}
    transition={{ duration: 0.22 }}
    className="absolute inset-0 w-full h-full select-none"
    style={{
      background:
        "radial-gradient(circle at 44% 40%, #eef5fc 0%, #dce9f6 64%, #c2d7ec 100%)",
    }}
  >
    <svg className="w-full h-full overflow-visible" viewBox="0 0 84 84">
      <defs>
        <path
          id="arcTopLabel"
          d="M 11.5 42 A 30.5 30.5 0 0 1 72.5 42"
          fill="none"
        />
        <path
          id="arcBotLabel"
          d="M 71.0 42 A 29.0 29.0 0 0 1 13.0 42"
          fill="none"
        />
      </defs>

      <circle
        cx="42"
        cy="42"
        r="37.5"
        fill="none"
        stroke="#5c7ea3"
        strokeWidth="0.7"
        strokeOpacity="0.34"
      />
      <circle
        cx="42"
        cy="42"
        r="19"
        fill="rgba(255, 255, 255, 0.42)"
        stroke="#5c7ea3"
        strokeWidth="0.65"
        strokeOpacity="0.28"
      />
      <path
        d="M37.5 34.8 L49.5 42 L37.5 49.2 Z"
        fill="#6d89aa"
        stroke="#526f90"
        strokeWidth="0.7"
        strokeLinejoin="round"
      />

      {/* 使用单行字符串字面量，避免 JSX 换行空白导致 textPath 偏心 */}
      <text
        fontSize="5.0"
        fontWeight="700"
        fill="#2c4a6e"
        letterSpacing="0.18em"
        textAnchor="middle"
      >
        <textPath href="#arcTopLabel" startOffset="50%">
          {"RONDO · MASTER"}
        </textPath>
      </text>
      <text
        fontSize="4.2"
        fontWeight="600"
        fill="#557599"
        letterSpacing="0.13em"
        textAnchor="middle"
      >
        <textPath href="#arcBotLabel" startOffset="50%">
          {"HIGH FIDELITY · 33⅓ RPM"}
        </textPath>
      </text>
    </svg>
  </motion.div>
);

/** 无封面时的 224×224 画廊封套复古母带默认插画。 */
export const CoverJacketFallbackArt: React.FC = () => (
  <motion.div
    key="no-jacket-master"
    initial={{ opacity: 0 }}
    animate={{ opacity: 1 }}
    exit={{ opacity: 0 }}
    transition={{ duration: 0.22 }}
    className="absolute inset-0 w-full h-full flex flex-col items-center justify-center select-none bg-[#f6f8fc] dark:bg-[#141a24] border border-[#1e3a5f]/15 dark:border-sky-200/15"
  >
    <div className="absolute inset-[9px] rounded-[14px] border border-[#1e3a5f]/20 dark:border-sky-200/15 pointer-events-none" />
    <div className="absolute inset-[12px] rounded-[12px] border border-[#1e3a5f]/10 dark:border-sky-200/10 pointer-events-none" />

    <div className="absolute top-[18px] text-[7px] font-bold tracking-[0.22em] text-[#3b6ea5] dark:text-sky-300/80 uppercase">
      Master Recording Series
    </div>

    <div className="flex flex-col items-center justify-center mt-[-4px]">
      <div className="w-14 h-14 flex items-center justify-center relative mb-2">
        <svg width="52" height="52" viewBox="0 0 52 52" fill="none">
          <circle
            cx="26"
            cy="26"
            r="22.5"
            stroke="#3b6ea5"
            strokeWidth="0.75"
            strokeOpacity="0.28"
            strokeDasharray="3, 2"
          />
          <circle
            cx="26"
            cy="26"
            r="19.5"
            stroke="#1e3a5f"
            strokeWidth="0.6"
            strokeOpacity="0.32"
          />
          <circle
            cx="26"
            cy="26"
            r="14"
            fill="rgba(59, 110, 165, 0.08)"
            stroke="#3b6ea5"
            strokeWidth="0.9"
            strokeOpacity="0.45"
          />
          <circle
            cx="26"
            cy="26"
            r="8.5"
            fill="rgba(219, 234, 254, 0.55)"
            stroke="#3b6ea5"
            strokeWidth="0.8"
            strokeOpacity="0.55"
          />
          <path
            d="M23.8 22.3 L30.2 26 L23.8 29.7 Z"
            fill="#3b6ea5"
            stroke="#1e3a5f"
            strokeWidth="0.6"
            strokeLinejoin="round"
          />
        </svg>
      </div>

      <div
        style={{ fontFamily: "serif, 'Times New Roman'" }}
        className="text-[16px] font-bold text-[#0f172a] dark:text-slate-100 tracking-[0.06em]"
      >
        Rondo
      </div>
      <div className="text-[7px] font-semibold text-[#476b94] dark:text-slate-400 tracking-[0.16em] mt-0.5">
        HIGH FIDELITY SOUND LABORATORY
      </div>
    </div>

    <div className="absolute bottom-[18px] w-[176px] flex flex-col items-center">
      <div className="w-full h-[0.5px] bg-[#1e3a5f]/20 dark:bg-sky-200/15 mb-1.5" />
      <div className="flex justify-between w-full text-[6.5px] font-semibold text-[#64748b] dark:text-slate-400 tracking-[0.08em]">
        <span>EST. 2026</span>
        <span>33⅓ RPM · STEREO</span>
        <span>SIDE A</span>
      </div>
    </div>
  </motion.div>
);
