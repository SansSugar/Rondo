/** @type {import('tailwindcss').Config} */
export default {
  darkMode: "class",
  content: [
    "./index.html",
    "./src/**/*.{js,ts,jsx,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        mica: "#F5F6F8",
        slate: {
          ink: "#0F172A",
          muted: "#475569",
          subtle: "#64748B",
        },
      },
      fontFamily: {
        sans: [
          '"Inter Variable"',
          "-apple-system",
          "BlinkMacSystemFont",
          '"Segoe UI Variable Text"',
          '"Segoe UI"',
          "Roboto",
          '"Noto Sans SC"',
          '"Noto Sans JP"',
          '"PingFang SC"',
          '"Hiragino Sans"',
          '"Microsoft YaHei"',
          "sans-serif",
        ],
        serif: [
          '"Noto Serif SC Variable"',
          '"Noto Serif SC"',
          '"Source Han Serif SC"',
          '"Songti SC"',
          '"STSong"',
          "Georgia",
          "Cambria",
          '"Times New Roman"',
          '"SimSun"',
          "serif",
        ],
      },
      boxShadow: {
        quartz: "0 16px 36px -8px rgba(15, 23, 42, 0.12), 0 4px 12px rgba(15, 23, 42, 0.04)",
        capsule: "0 14px 30px -6px rgba(15, 23, 42, 0.18), 0 2px 6px rgba(15, 23, 42, 0.04)",
      },
    },
  },
  plugins: [],
}
