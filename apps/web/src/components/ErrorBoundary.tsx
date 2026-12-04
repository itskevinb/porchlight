import { Component, type ReactNode } from "react";

// A page that throws while rendering would otherwise unmount the whole app (React 19), leaving a blank screen in the
// home-screen app until it's force-quit. This shows what happened and a way back instead.
export class ErrorBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state = { error: null as Error | null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error) {
    console.error("Porchlight page error:", error);
  }

  render() {
    if (!this.state.error) return this.props.children;
    return (
      <main>
        <div className="page empty">
          <p>Something went wrong on this page.</p>
          <p className="hint">{this.state.error.message}</p>
          <button type="button" className="primary-button" onClick={() => location.replace("/")}>
            Reload Porchlight
          </button>
        </div>
      </main>
    );
  }
}
