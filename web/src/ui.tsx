import { useEffect, useState, type ReactNode } from 'react'
import { codeUrl, pct } from './site'
import type { UiError } from './types'

/** A path in the repository, linked when the repository URL is configured. */
export function Code({ path, label }: { path: string; label?: string }) {
  const url = codeUrl(path)
  const text = <code>{label ?? path}</code>
  return url ? (
    <a className="code-link" href={url}>
      {text}
    </a>
  ) : (
    text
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
  const soft = error.code.startsWith('RATE') || error.code.startsWith('BUDGET')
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
    <div className={`alert ${soft ? 'alert-soft' : ''}`} role="alert">
      <div className="alert-head">
        <span className="pill">{soft ? 'Limit' : 'Error'}</span>
        <b>{error.title}</b>
        {onDismiss && (
          <button className="x" onClick={onDismiss} aria-label="Close message">
            ×
          </button>
        )}
      </div>
      <p>{error.message}</p>
      {error.hint && (
        <p>
          <b>What you can do:</b> {error.hint}
        </p>
      )}
      {waiting && (
        <p>
          Try again in <b>{fmtWait(left)}</b>.
        </p>
      )}
      <details className="tech">
        <summary>Technical details</summary>
        <pre>{details}</pre>
      </details>
      {(actions || onRetry || onDismiss) && (
        <div className="alert-actions">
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
      )}
    </div>
  )
}

export function Bar({ v }: { v: number }) {
  return (
    <span className="bar bar-cell" title={pct(v)}>
      <span className="bar-fill" style={{ width: pct(v) }} />
      <span className="bar-label">{pct(v)}</span>
    </span>
  )
}

