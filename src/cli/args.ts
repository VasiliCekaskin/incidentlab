/** Minimal --flag value parser (no dependency). */
export function parseArgs(argv = process.argv.slice(2)): Record<string, string | true> {
  const out: Record<string, string | true> = {}
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!
    if (!a.startsWith('--')) continue
    const [k, v] = a.slice(2).split('=', 2) as [string, string | undefined]
    if (v !== undefined) out[k] = v
    else if (argv[i + 1] && !argv[i + 1]!.startsWith('--')) out[k] = argv[++i]!
    else out[k] = true
  }
  return out
}
export const list = (v: string | true | undefined, all: readonly string[], dflt: readonly string[]) =>
  v === undefined ? [...dflt] : v === true || v === 'all' ? [...all] : v.split(',').map((x) => x.trim())
