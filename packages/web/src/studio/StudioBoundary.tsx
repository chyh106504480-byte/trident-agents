import { Component, type ErrorInfo, type ReactNode } from 'react'

/**
 * Last line of defence: a render crash shows one plain sentence and a way to try again.
 * Inline styles on purpose, so the message still reads if the stylesheet is what failed.
 */
export class StudioBoundary extends Component<{ children: ReactNode }, { error: Error | null }> {
  state: { error: Error | null } = { error: null }

  static getDerivedStateFromError(error: Error): { error: Error } {
    return { error }
  }

  override componentDidCatch(_error: Error, _info: ErrorInfo): void {
    // The fallback below carries the message; nothing else to record in the page itself.
  }

  override render(): ReactNode {
    const { error } = this.state
    if (error === null) return this.props.children
    return (
      <div
        role="alert"
        style={{
          position: 'fixed',
          inset: 0,
          display: 'grid',
          placeContent: 'center',
          gap: 14,
          padding: 24,
          textAlign: 'center',
          font: '14px/1.6 system-ui, sans-serif',
          background: 'Canvas',
          color: 'CanvasText',
        }}
      >
        <div style={{ fontSize: 16, fontWeight: 600 }}>界面出了点问题</div>
        <div style={{ opacity: 0.7, maxWidth: 420 }}>你的会话和草稿都还在。重新载入一次通常就好了。</div>
        <details style={{ opacity: 0.6, fontSize: 12 }}>
          <summary>错误信息</summary>
          <div style={{ marginTop: 6, overflowWrap: 'anywhere' }}>{error.message}</div>
        </details>
        <div>
          <button
            type="button"
            onClick={() => window.location.reload()}
            style={{ font: 'inherit', padding: '7px 20px', borderRadius: 99, border: '1px solid currentColor', background: 'transparent', color: 'inherit', cursor: 'pointer' }}
          >
            重新载入
          </button>
        </div>
      </div>
    )
  }
}
