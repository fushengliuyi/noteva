import { Component, type ErrorInfo, type ReactNode } from "react";
import { AlertTriangle, RotateCcw } from "lucide-react";

interface EditorErrorBoundaryProps {
  resetKey: string;
  children: ReactNode;
}

interface EditorErrorBoundaryState {
  hasError: boolean;
  message: string | null;
}

/**
 * Contains any editor renderer crash inside the canvas so the file tree, tabs,
 * autosave WAL and local history stay alive instead of blanking the whole app.
 */
export class EditorErrorBoundary extends Component<
  EditorErrorBoundaryProps,
  EditorErrorBoundaryState
> {
  state: EditorErrorBoundaryState = { hasError: false, message: null };

  static getDerivedStateFromError(error: unknown): EditorErrorBoundaryState {
    return {
      hasError: true,
      message: error instanceof Error ? error.message : String(error),
    };
  }

  componentDidCatch(error: Error, info: ErrorInfo): void {
    console.error("[Noteva] Editor renderer crashed:", error, info.componentStack);
  }

  componentDidUpdate(prevProps: EditorErrorBoundaryProps): void {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, message: null });
    }
  }

  private handleReset = (): void => {
    this.setState({ hasError: false, message: null });
  };

  render(): ReactNode {
    if (this.state.hasError) {
      return (
        <div className="editor-crash-fallback">
          <AlertTriangle size={20} />
          <h3>编辑器渲染出现异常</h3>
          <p>
            当前文档缓冲区与本地历史仍然安全。你可以重新载入编辑器继续编辑，或切换到源码视图检查文档结构。
          </p>
          {this.state.message && (
            <code className="crash-detail">{this.state.message}</code>
          )}
          <button type="button" className="primary-btn" onClick={this.handleReset}>
            <RotateCcw size={14} />
            <span>重新载入编辑器</span>
          </button>
        </div>
      );
    }
    return this.props.children;
  }
}
