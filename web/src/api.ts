/**
 * Reads the Server-Sent Events stream with fetch (not EventSource: EventSource
 * reconnects automatically, which would silently start a second paid run).
 */
export interface RunParams { scenario: string; model: string; retrieval: string; role: string; inject?: string }

export async function streamRun(p: RunParams, onEvent: (type: string, data: any) => void, signal: AbortSignal): Promise<void> {
  const qs = new URLSearchParams({ scenario: p.scenario, model: p.model, retrieval: p.retrieval, role: p.role, ...(p.inject ? { inject: p.inject } : {}) })
  const res = await fetch(`/api/run?${qs}`, { signal, headers: { accept: 'text/event-stream' } })
  if (!res.ok || !res.body) {
    let msg = `Request failed (${res.status})`
    try {
      msg = ((await res.json()) as { error?: string }).error ?? msg
    } catch {}
    throw new Error(msg)
  }
  const reader = res.body.pipeThrough(new TextDecoderStream()).getReader()
  let buf = ''
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    buf += value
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
      if (data.length) onEvent(type, JSON.parse(data.join('\n')))
    }
  }
}

export async function getJson<T>(url: string): Promise<T | null> {
  try {
    const res = await fetch(url, { cache: 'no-store' })
    return res.ok ? ((await res.json()) as T) : null
  } catch {
    return null
  }
}
