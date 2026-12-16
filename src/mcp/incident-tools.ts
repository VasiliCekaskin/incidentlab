/** These seven tools read the selected incident. They never query the runbook corpus. */
import { z } from 'zod'
import { LIMITS } from '../config/limits'
import { SERVICES, type LogLevel, type LogLine, type Scenario } from '../scenarios'
import { SERVICE_NAMES } from '../scenarios/services'
import { LOG_LEVELS } from '../scenarios/types'
import type { RegisterTool } from './server'

const serviceName = z.enum(SERVICE_NAMES)

export function registerIncidentTools(register: RegisterTool, scenario: Scenario) {
  register('list_services', 'List the services of the system with owners and dependencies.', {}, () =>
    Object.values(SERVICES)
      .map((d) => `${d.name} (owner ${d.owner}) -> depends on: ${d.dependsOn.join(', ') || 'nothing'}. ${d.description}`)
      .join('\n') + `\n\nIncident window: ${scenario.windowStart} to ${scenario.windowEnd}. Alert fired ${scenario.alert.firedAt} on ${scenario.alert.service}: ${scenario.alert.title}.`,
  )

  registerLogTools(register, scenario)
  registerMetricTools(register, scenario)
  registerChangeTools(register, scenario)
}

function registerLogTools(register: RegisterTool, scenario: Scenario) {
  register(
    'get_log_stats',
    'Summarise logs: counts per service and level, plus the most frequent WARN/ERROR message patterns with first/last occurrence and an example log id. Start here before reading raw logs.',
    { service: serviceName.optional(), start: z.string().optional(), end: z.string().optional() },
    ({ service, start, end }) => {
      const from = parseTime(start, scenario.windowStart, scenario)
      const to = parseTime(end, scenario.windowEnd, scenario)
      const lines = scenario.logs.filter((line) => (!service || line.service === service) && line.ts >= from && line.ts <= to)
      const counts = new Map<string, Record<string, number>>()
      const patterns = new Map<string, { count: number; first: string; last: string; example: string; service: string; level: string }>()
      for (const line of lines) {
        const byLevel = counts.get(line.service) ?? {}
        byLevel[line.level] = (byLevel[line.level] ?? 0) + 1
        counts.set(line.service, byLevel)
        if (levelRank(line.level) < levelRank('WARN')) continue
        const key = `${line.service}|${line.level}|${messagePattern(line.message)}`
        const pattern = patterns.get(key)
        if (pattern) {
          pattern.count++
          pattern.last = line.ts
        } else patterns.set(key, { count: 1, first: line.ts, last: line.ts, example: line.id, service: line.service, level: line.level })
      }
      const countText = [...counts.entries()]
        .sort()
        .map(([name, byLevel]) => `${name}: ${LOG_LEVELS.map((level) => `${level}=${byLevel[level] ?? 0}`).join(' ')}`)
        .join('\n')
      const top = [...patterns.entries()]
        .sort((a, b) => b[1].count - a[1].count)
        .slice(0, 10)
        .map(([key, pattern]) => `${pattern.count}x ${pattern.service} ${pattern.level} first=${pattern.first} last=${pattern.last} example=${pattern.example} pattern="${cleanText(key.split('|')[2] ?? '')}"`)
        .join('\n')
      return `Logs ${from} to ${to}${service ? ` for ${service}` : ''}: ${lines.length} lines\n${countText}\n\nTop WARN/ERROR patterns:\n${top || '(none)'}`
    },
  )

  register(
    'query_logs',
    'Return raw log lines (chronological, at most `limit`, newest matches win when truncated). Filter by service, minimum level, case-insensitive substring and time range.',
    {
      service: serviceName.optional(),
      min_level: z.enum(LOG_LEVELS).optional(),
      contains: z.string().max(120).optional(),
      start: z.string().optional(),
      end: z.string().optional(),
      limit: z.number().int().min(1).max(50).optional(),
    },
    ({ service, min_level, contains, start, end, limit = 25 }) => {
      const from = parseTime(start, scenario.windowStart, scenario)
      const to = parseTime(end, scenario.windowEnd, scenario)
      const needle = contains?.toLowerCase()
      const matches = scenario.logs.filter(
        (line) =>
          (!service || line.service === service) &&
          (!min_level || levelRank(line.level) >= levelRank(min_level)) &&
          (!needle || line.message.toLowerCase().includes(needle)) &&
          line.ts >= from &&
          line.ts <= to,
      )
      const shown = matches.slice(-limit)
      const head = `${matches.length} matching lines${matches.length > shown.length ? `, showing the last ${shown.length}` : ''}`
      return `${head}\n${shown.map(formatLog).join('\n')}`
    },
  )
}

function registerMetricTools(register: RegisterTool, scenario: Scenario) {
  register('list_metrics', 'List available metric series (service/name/unit).', { service: serviceName.optional() }, ({ service }) =>
    scenario.metrics
      .filter((seriesItem) => !service || seriesItem.service === service)
      .map((seriesItem) => `${seriesItem.service}/${seriesItem.name} (${seriesItem.unit})`)
      .join('\n') || 'no metrics for this service',
  )

  register(
    'get_metrics',
    'Get one metric series, averaged into buckets of step_minutes (default 5), with a summary: baseline (first 30 min), recent (last 15 min), max, and the largest level shift. Cite metrics as M:<service>/<name>.',
    {
      service: serviceName,
      metric: z.string().max(60),
      step_minutes: z.number().int().min(1).max(30).optional(),
      start: z.string().optional(),
      end: z.string().optional(),
    },
    ({ service, metric, step_minutes = 5, start, end }) => {
      const series = scenario.metrics.find((seriesItem) => seriesItem.service === service && seriesItem.name === metric)
      if (!series) {
        const available = scenario.metrics.filter((seriesItem) => seriesItem.service === service).map((seriesItem) => seriesItem.name)
        throw new Error(`no metric ${service}/${metric}. Available: ${available.join(', ') || 'none'}`)
      }
      const from = parseTime(start, scenario.windowStart, scenario)
      const to = parseTime(end, scenario.windowEnd, scenario)
      const points = series.points.filter(([t]) => t >= from && t <= to)
      const values = points.map(([, v]) => v)
      const buckets: string[] = []
      for (let i = 0; i < points.length; i += step_minutes) {
        const slice = points.slice(i, i + step_minutes)
        buckets.push(`${slice[0]![0].slice(11, 16)} ${round(mean(slice.map(([, v]) => v)))}`)
      }
      // Compare five minutes on each side of every possible change point.
      let shiftAt = ''
      let shiftDelta = 0
      for (let i = 5; i < values.length - 5; i++) {
        const delta = mean(values.slice(i, i + 5)) - mean(values.slice(i - 5, i))
        if (Math.abs(delta) > Math.abs(shiftDelta)) {
          shiftDelta = delta
          shiftAt = points[i]![0]
        }
      }
      const maximum = Math.max(...values)
      const maxAt = points[values.indexOf(maximum)]?.[0]
      return [
        `M:${service}/${metric} (${series.unit}), ${from} to ${to}, ${step_minutes}-minute averages (HH:MM UTC value):`,
        buckets.join(' | '),
        `baseline(first 30m)=${round(mean(values.slice(0, 30)))} recent(last 15m)=${round(mean(values.slice(-15)))} max=${round(maximum)} at ${maxAt}`,
        shiftAt ? `largest level shift: ${shiftDelta > 0 ? '+' : ''}${round(shiftDelta)} around ${shiftAt}` : '',
      ].join('\n')
    },
  )
}

function registerChangeTools(register: RegisterTool, scenario: Scenario) {
  register(
    'list_changes',
    'List production changes (deploys, config pushes, feature flag changes) with id, time, author and summary. Default: the 14 days before the end of the incident window. Changes that cause incidents usually land minutes to days before the alert fires, so do not set `since` to the alert time.',
    { service: serviceName.optional(), since: z.string().optional(), kind: z.enum(['deploy', 'config', 'flag']).optional() },
    ({ service, since, kind }) => {
      const lookback = new Date(Date.parse(scenario.windowEnd) - 14 * 86_400_000).toISOString()
      const from = parseTime(since, lookback, scenario)
      const matches = scenario.changes.filter(
        (change) =>
          (!service || change.service === service) &&
          (!kind || change.kind === kind) &&
          change.ts >= lookback &&
          change.ts <= scenario.windowEnd,
      )
      const rows = matches.filter((change) => change.ts >= from)
      // A narrow `since` silently hiding the cause (which usually precedes the
      // alert) is the most common way agents miss it: say that more exist.
      const hidden = matches.length - rows.length
      const note = hidden > 0 ? `\n(${hidden} earlier change${hidden === 1 ? '' : 's'} for this filter before ${from}; call again without \`since\` to include them)` : ''
      return (rows.length
        ? rows.map((change) => `${change.id} ${change.ts} ${change.kind} ${change.service}${change.version ? ` ${change.version}` : ''} by ${change.author}: ${cleanText(change.summary)}`).join('\n')
        : 'no changes in range') + note
    },
  )

  register('get_change_diff', 'Show the diff / exact change of one change id from list_changes.', { change_id: z.string().max(40) }, ({ change_id }) => {
    const change = scenario.changes.find((item) => item.id === change_id)
    if (!change) throw new Error(`unknown change id ${change_id}`)
    return `${change.id} (${change.kind} ${change.service}${change.version ? ` ${change.version}` : ''}, ${change.ts}, ${change.author}): ${change.summary}\n${change.diff.slice(0, LIMITS.maxToolOutputChars - 300)}`
  })
}

const cleanText = (s: string) =>
  // eslint-disable-next-line no-control-regex
  s.replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, ' ').slice(0, LIMITS.maxLogLineChars)

const formatLog = (line: LogLine) => `${line.id} ${line.ts} ${line.service} ${line.level} ${cleanText(line.message)}`
const levelRank = (level: LogLevel) => LOG_LEVELS.indexOf(level)

// Group repeated messages even when request IDs, order numbers or timings differ.
const messagePattern = (message: string) =>
  message
    .replace(/\b[0-9a-f]{8,}\b/gi, '<id>')
    .replace(/SKU-\d+|ORD-\d+|inv-ORD-\d+/g, '<id>')
    .replace(/\d+(\.\d+)?/g, '#')
    .slice(0, 160)

function parseTime(s: string | undefined, fallback: string, scenario: Scenario): string {
  if (!s) return fallback
  const t = Date.parse(s)
  if (Number.isNaN(t)) throw new Error(`invalid timestamp "${s}" (use ISO 8601, e.g. ${scenario.windowStart})`)
  return new Date(t).toISOString().replace(/\.\d{3}Z$/, 'Z')
}

const mean = (xs: number[]) => (xs.length ? xs.reduce((a, b) => a + b, 0) / xs.length : 0)
const round = (x: number) => (Math.abs(x) >= 100 ? Math.round(x) : Math.round(x * 100) / 100)
