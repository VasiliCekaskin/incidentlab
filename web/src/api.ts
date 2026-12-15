/**
 * Talks to the API and turns every way it can fail into a UiError the page
 * can explain. Runs are read with fetch, not EventSource: EventSource
 * reconnects automatically, which would silently start a second paid run.
 */
import type { UiError } from './types'

export interface RunParams { scenario: string; model: string; retrieval: string; role: string; inject?: string; mockError?: string }

/** The server pings every 10 s; this much silence means the run is stuck. */
const STALL_MS = 45_000

export class ApiError extends Error {
  constructor(readonly info: UiError) {
    super(info.title)
  }
}

const now = () => new Date().toISOString()

/** Errors that happen before or outside the server's own error handling. */
export function clientError(kind: 'offline' | 'network' | 'stalled' | 'dropped' | 'bad_data', detail?: string): UiError {
  const base = { at: now(), technical: detail }
  switch (kind) {
    case 'offline':
      return { ...base, code: 'OFFLINE', title: 'You are offline', message: 'Your device has no internet connection right now.', hint: 'Reconnect and try again.', retryable: true }
    case 'network':
      return { ...base, code: 'NETWORK', title: 'Could not reach the server', message: 'The request did not get through. This can be a network hiccup, a VPN or a content blocker.', hint: 'Check your connection and try again.', retryable: true }
    case 'stalled':
      return { ...base, code: 'STALLED', title: 'The run stopped responding', message: `No sign of life from the server for ${STALL_MS / 1000} seconds, so the page gave up waiting.`, hint: 'Try again. If it happens repeatedly, pick a faster model.', retryable: true }
    case 'dropped':
      return { ...base, code: 'STREAM_DROPPED', title: 'The connection dropped mid-run', message: 'The live connection to the investigation ended before the run finished. What arrived so far is still shown.', hint: 'Try again. Mobile networks sometimes drop long connections.', retryable: true }
    case 'bad_data':
      return { ...base, code: 'BAD_RESPONSE', title: 'The server sent something unexpected', message: 'The answer could not be read. This is a bug on our side.', hint: 'Reload the page and try again.', retryable: true }
  }
}

/** Builds a UiError from a non-2xx response: our JSON error, or a gateway page. */
async function httpError(res: Response): Promise<UiError> {
  const text = await res.text().catch(() => '')
  try {
    const body = JSON.parse(text) as { error?: Partial<UiError> | string }
    if (body.error && typeof body.error === 'object' && body.error.code) {
      return { hint: '', message: '', title: 'Error', retryable: false, ...body.error, code: body.error.code, httpStatus: res.status, at: now() }
    }
  } catch {}
  const technical = `HTTP ${res.status}${text ? `: ${text.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim().slice(0, 160)}` : ''}`
  if (res.status === 502 || res.status === 500)
    return { code: `HTTP_${res.status}`, title: 'The server crashed', message: 'The demo server failed before it could explain what went wrong. That is a bug on our side, not something you did.', hint: 'Try again in a minute.', retryable: true, httpStatus: res.status, at: now(), technical }
  if (res.status === 503 || res.status === 504)
    return { code: `HTTP_${res.status}`, title: 'The server is not answering', message: 'The demo server is overloaded or took too long to respond.', hint: 'Try again in a minute.', retryable: true, httpStatus: res.status, at: now(), technical }
  if (res.status === 403)
    return { code: 'HTTP_403', title: 'Request blocked', message: 'The request was refused before it reached the demo.', hint: 'Reload the page. If you use a VPN or blocker, try without it.', retryable: false, httpStatus: 403, at: now(), technical }
  return { code: `HTTP_${res.status}`, title: `Unexpected answer (HTTP ${res.status})`, message: 'The server answered in a way the page does not understand.', hint: 'Reload the page and try again.', retryable: true, httpStatus: res.status, at: now(), technical }
}

/**
 * Starts a run and calls onEvent for every server event. Resolves when the
 * server ends the run; throws ApiError if the run could not start or the
 * connection failed; throws a DOMException AbortError if the visitor stopped.
 */
export async function streamRun(p: RunParams, onEvent: (type: string, data: any) => void, signal: AbortSignal): Promise<void> {
  const qs = new URLSearchParams({ scenario: p.scenario, model: p.model, retrieval: p.retrieval, role: p.role, ...(p.inject ? { inject: p.inject } : {}), ...(p.mockError ? { mock_error: p.mockError } : {}) })
  let res: Response
  try {
    res = await fetch(`/api/run?${qs}`, { signal, headers: { accept: 'text/event-stream' }, cache: 'no-store' })
  } catch (e) {
    if (signal.aborted) throw e
    throw new ApiError(clientError(navigator.onLine === false ? 'offline' : 'network', (e as Error).message))
  }
  if (!res.ok) throw new ApiError(await httpError(res))
  if (!res.body || !(res.headers.get('content-type') ?? '').includes('text/event-stream')) throw new ApiError(clientError('bad_data', `content-type ${res.headers.get('content-type')}`))

  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  let ended = false
  let stalled = false
  let watchdog = setTimeout(onStall, STALL_MS)
  function onStall() {
    stalled = true
    reader.cancel().catch(() => {})
  }
  try {
    for (;;) {
      let chunk: ReadableStreamReadResult<string>
      try {
        chunk = await reader.read()
      } catch (e) {
        if (signal.aborted) throw e
        if (stalled) throw new ApiError(clientError('stalled'))
        throw new ApiError(clientError(navigator.onLine === false ? 'offline' : 'dropped', (e as Error).message))
      }
      if (chunk.done) break
      clearTimeout(watchdog)
      watchdog = setTimeout(onStall, STALL_MS)
      buf += chunk.value
      let i
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const block = buf.slice(0, i)
        buf = buf.slice(i + 2)
        let type = 'message'
        const data: string[] = []
        for (const line of block.split('\n')) {
          if (line.startsWith('event: ')) type = line.slice(7)
          else if (line.startsWith('data: ')) data.push(line.slice(6))
        }
        if (!data.length) continue // ping comment
        let parsed: unknown
        try {
          parsed = JSON.parse(data.join('\n'))
        } catch {
          console.warn('unreadable event', type)
          continue
        }
        if (type === 'end') ended = true
        else onEvent(type, parsed)
      }
    }
  } finally {
    clearTimeout(watchdog)
  }
  if (stalled) throw new ApiError(clientError('stalled'))
  if (!ended && !signal.aborted) throw new ApiError(clientError('dropped'))
}

export type Loaded<T> = { ok: true; data: T } | { ok: false; error: UiError }

export async function getJson<T>(url: string): Promise<Loaded<T>> {
  let res: Response
  try {
    res = await fetch(url, { cache: 'no-store' })
  } catch (e) {
    return { ok: false, error: clientError(navigator.onLine === false ? 'offline' : 'network', (e as Error).message) }
  }
  if (!res.ok) return { ok: false, error: await httpError(res) }
  try {
    return { ok: true, data: (await res.json()) as T }
  } catch (e) {
    return { ok: false, error: clientError('bad_data', (e as Error).message) }
  }
}
