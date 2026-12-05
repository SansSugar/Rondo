import { Component, ErrorInfo, ReactNode } from "react";
import { translate } from "../../i18n";

export interface ErrorBoundaryProps {
  children: ReactNode;
  title?: string;
  isGlobal?: boolean;
  onReset?: () => void;
  fallback?: ReactNode;
}

interface ErrorBoundaryState {
  hasError: boolean;
  error: Error | null;
  errorInfo: ErrorInfo | null;
  copied: boolean;
}

/**
 * React 渲染错误边界组件。
 * 捕获子树运行时异常并展示诊断信息、日志复制与重试恢复入口。
 */
export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  constructor(props: ErrorBoundaryProps) {
    super(props);
    this.state = {
      hasError: false,
      error: null,
      errorInfo: null,
      copied: false,
    };
  }

  static getDerivedStateFromError(error: Error): Partial<ErrorBoundaryState> {
    return { hasError: true, error };
  }

  componentDidCatch(error: Error, errorInfo: ErrorInfo): void {
    this.setState({ errorInfo });
    console.error(`[ErrorBoundary - ${this.props.title || "Component"}] 捕获到运行时异常:`, error, errorInfo);
  }

  handleReset = () => {
    this.setState({ hasError: false, error: null, errorInfo: null, copied: false });
    if (this.props.onReset) {
      this.props.onReset();
    }
  };

  handleReload = () => {
    window.location.reload();
  };

  handleCopy = async () => {
    const { error, errorInfo } = this.state;
    const errorDetails = [
      translate("errorBoundary.reportHeader"),
      translate("errorBoundary.reportComponent", {
        name: this.props.title || translate("errorBoundary.reportUnknownComponent"),
      }),
      translate("errorBoundary.reportTime", { time: new Date().toLocaleString() }),
      translate("errorBoundary.reportMessage", {
        message: error?.message || translate("errorBoundary.reportUnknownError"),
      }),
      translate("errorBoundary.reportStack", {
        stack: error?.stack || translate("errorBoundary.reportNoStack"),
      }),
      translate("errorBoundary.reportTree", {
        tree: errorInfo?.componentStack || translate("errorBoundary.reportNoTree"),
      }),
    ].join("\n\n");

    try {
      await navigator.clipboard.writeText(errorDetails);
      this.setState({ copied: true });
      setTimeout(() => this.setState({ copied: false }), 2000);
    } catch {
      console.warn("无法直接写入剪贴板，请手动复制控制台日志");
    }
  };

  render(): ReactNode {
    if (this.state.hasError) {
      if (this.props.fallback) {
        return this.props.fallback;
      }

      const {
        title = translate(
          this.props.isGlobal ? "errorBoundary.globalTitle" : "errorBoundary.defaultTitle"
        ),
        isGlobal = false,
      } = this.props;
      const { error, copied } = this.state;

      return (
        <div
          className={`flex flex-col items-center justify-center p-6 text-center select-none font-sans z-50 ${
            isGlobal ? "fixed inset-0 bg-slate-900/60 backdrop-blur-xl" : "w-full h-full min-h-[180px]"
          }`}
        >
          <div
            style={{
              background: "var(--quartz-modal-glass-dense)",
              backdropFilter: "blur(20px) saturate(180%)",
              WebkitBackdropFilter: "blur(20px) saturate(180%)",
            }}
            className="max-w-md w-full p-6 rounded-3xl border border-red-200/60 dark:border-red-500/25 shadow-[0_20px_40px_-15px_rgba(15,23,42,0.15),inset_0_1px_1px_rgba(255,255,255,0.9)] dark:shadow-[0_20px_40px_-15px_rgba(0,0,0,0.55),inset_0_1px_1px_rgba(255,255,255,0.10)] flex flex-col items-center text-slate-800 dark:text-slate-100 animate-in fade-in zoom-in-95 duration-200"
          >
            <div className="w-12 h-12 rounded-2xl bg-red-500/10 border border-red-500/20 flex items-center justify-center text-red-500 dark:text-red-400 mb-3 shadow-sm">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2" className="w-6 h-6">
                <circle cx="12" cy="12" r="10" />
                <line x1="12" y1="8" x2="12" y2="12" />
                <line x1="12" y1="16" x2="12.01" y2="16" />
              </svg>
            </div>

            <h3 className="text-base font-bold text-slate-900 dark:text-slate-100 tracking-wide mb-1">
              {title}
            </h3>
            <p className="text-xs text-slate-500 dark:text-slate-400 mb-4 px-2 line-clamp-2">
              {error?.message || translate("errorBoundary.defaultMessage")}
            </p>

            {error?.stack && (
              <div className="w-full mb-4 text-left">
                <details className="text-[10px] text-slate-500 dark:text-slate-400 group">
                  <summary className="text-slate-400 hover:text-slate-600 dark:hover:text-slate-200 transition-colors list-none flex items-center justify-center gap-1 py-1">
                    <span>{translate("errorBoundary.viewStack")}</span>
                    <span className="transition-transform group-open:rotate-180">▾</span>
                  </summary>
                  <pre className="mt-2 p-2.5 rounded-xl bg-slate-100/90 dark:bg-slate-900/80 text-slate-700 dark:text-slate-300 font-mono text-[9.5px] max-h-32 overflow-y-auto leading-relaxed whitespace-pre-wrap break-all border border-slate-200/60 dark:border-white/10 select-text">
                    {error.stack}
                  </pre>
                </details>
              </div>
            )}

            <div className="flex items-center gap-2 w-full justify-center pt-1 flex-wrap">
              <button
                type="button"
                onClick={this.handleCopy}
                className="quartz-btn quartz-btn-secondary quartz-btn-capsule px-3.5"
              >
                {copied ? translate("errorBoundary.copiedLog") : translate("errorBoundary.copyLog")}
              </button>

              <button
                type="button"
                onClick={this.handleReset}
                className="quartz-btn quartz-btn-primary quartz-btn-capsule px-4 shrink-0"
              >
                {translate("errorBoundary.retry")}
              </button>

              {isGlobal && (
                <button
                  type="button"
                  onClick={this.handleReload}
                  className="quartz-btn quartz-btn-secondary quartz-btn-capsule px-3.5"
                >
                  {translate("errorBoundary.reload")}
                </button>
              )}
            </div>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
