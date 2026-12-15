import { useEffect, useState, type ReactNode } from 'react'
import { Pixel, type SpriteName } from './pixels'
import type { UiError } from './types'

/** A 90s desktop window: title bar, then content. */
export function Win({ title, icon, children, id, className }: { title: string; icon?: SpriteName; children: ReactNode; id?: string; className?: string }) {
  return (
    <section className={`win ${className ?? ''}`} id={id} aria-labelledby={id ? `${id}-t` : undefined}>
      <div className="win-title">
        {icon && <Pixel name={icon} size={16} />}
        <h2 id={id ? `${id}-t` : undefined}>{title}</h2>
        <span className="win-buttons" aria-hidden="true">
          <span>_</span>
          <span>□</span>
          <span>×</span>
        </span>
      </div>
      <div className="win-body">{children}</div>
    </section>
  )
}

export function fmtWait(sec: number): string {
  if (sec <= 0) return 'now'
  if (sec < 90) return `${sec} s`
  const m = Math.ceil(sec / 60)
  if (m < 90) return `${m} min`
  const h = Math.floor(m / 60)
  return `${h} h ${m % 60} min`
}

function useCountdown(seconds?: number, from?: string) {
  const end = seconds ? Date.parse(from ?? new Date().toISOString()) + seconds * 1000 : 0
  const [left, setLeft] = useState(() => (end ? Math.max(0, Math.round((end - Date.now()) / 1000)) : 0))
  useEffect(() => {
    if (!end) return
    const t = setInterval(() => setLeft(Math.max(0, Math.round((end - Date.now()) / 1000))), 1000)
    return () => clearInterval(t)
  }, [end])
  return end ? left : undefined
}

/**
 * The one way the page shows a failure: what happened, what to do, whether a
 * retry helps (with a countdown if there is a known time), and the technical
 * details for a bug report.
 */
export function ErrorBox({ error, onRetry, onDismiss, actions }: { error: UiError; onRetry?: () => void; onDismiss?: () => void; actions?: ReactNode }) {
  const left = useCountdown(error.retryAfterSec, error.at)
  const waiting = left !== undefined && left > 0
  const details = [
    `code: ${error.code}`,
    error.httpStatus ? `http: ${error.httpStatus}` : null,
    error.requestId ? `request id: ${error.requestId}` : null,
    `time: ${error.at}`,
    error.technical ? `detail: ${error.technical}` : null,
  ]
    .filter(Boolean)
    .join('\n')
  return (
    <div className="dialog" role="alert">
      <div className="dialog-title">
        <span>{error.code.startsWith('RATE') || error.code.startsWith('BUDGET') ? 'Please wait' : 'Error'}</span>
        {onDismiss && (
          <button className="x" onClick={onDismiss} aria-label="Close message">
            ×
          </button>
        )}
      </div>
      <div className="dialog-body">
        <Pixel name={waiting ? 'hourglass' : 'warning'} size={48} />
        <div>
          <p className="dialog-head">{error.title}</p>
          <p>{error.message}</p>
          {error.hint && (
            <p>
              <b>What you can do:</b> {error.hint}
            </p>
          )}
          {waiting && (
            <p className="countdown">
              Try again in <b>{fmtWait(left)}</b>.
            </p>
          )}
          <details className="tech">
            <summary>Technical details</summary>
            <pre>{details}</pre>
          </details>
        </div>
      </div>
      <div className="dialog-actions">
        {actions}
        {onRetry && error.retryable && (
          <button className="btn" onClick={onRetry} disabled={waiting}>
            {waiting ? `Wait ${fmtWait(left)}` : 'Try again'}
          </button>
        )}
        {onDismiss && (
          <button className="btn" onClick={onDismiss}>
            OK
          </button>
        )}
      </div>
    </div>
  )
}
