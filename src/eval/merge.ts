/**
 * Combines all committed eval result files into one run set: for each
 * (model, retrieval, scenario, injectionCase) the newest file wins, so
 * separate eval invocations (e.g. one per model) combine.
 */
import { readdirSync, readFileSync } from 'node:fs'
import type { EvalReport, EvalRun } from './types'

export function loadMergedRuns(dir = 'eval/results'): { runs: EvalRun[]; metas: EvalReport['meta'][] } {
  const files = readdirSync(dir)
    .filter((f) => f.endsWith('.json') && !f.endsWith('.partial.json'))
    .sort()
  const reports = files.map((f) => ({ file: f, report: JSON.parse(readFileSync(`${dir}/${f}`, 'utf8')) as EvalReport }))
  const latest = new Map<string, { file: string; runs: EvalRun[] }>()
  for (const { file, report } of reports) {
    for (const r of report.runs) {
      const key = `${r.model}|${r.retrieval}|${r.scenario}|${r.injectionCase ?? ''}`
      const cur = latest.get(key)
      if (!cur || cur.file !== file) latest.set(key, { file, runs: [r] })
      else cur.runs.push(r)
    }
  }
  const usedFiles = new Set([...latest.values()].map((x) => x.file))
  return {
    runs: [...latest.values()].flatMap((x) => x.runs),
    metas: reports.filter((r) => usedFiles.has(r.file)).map((r) => r.report.meta),
  }
}
