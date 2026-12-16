/** Whoever deploys a copy sets these as GitHub variables; nothing personal is hardcoded. */
export const SITE = {
  repo: import.meta.env.VITE_REPO_URL ?? '',
  ownerName: import.meta.env.VITE_OWNER_NAME ?? '',
  ownerUrl: import.meta.env.VITE_OWNER_URL ?? '',
  imprint: import.meta.env.VITE_IMPRINT_URL ?? '',
  privacy: import.meta.env.VITE_PRIVACY_URL ?? '',
}

/** Link to a file or folder in the repository (folders end with "/"). */
export function codeUrl(path: string): string {
  if (!SITE.repo) return ''
  return `${SITE.repo}/${path.endsWith('/') ? 'tree' : 'blob'}/main/${path.replace(/\/$/, '')}`
}

export const pct = (x: number) => `${Math.round(x * 100)}%`
export const usd = (x: number) => (x < 0.01 ? `$${x.toFixed(4)}` : `$${x.toFixed(3)}`)
export const secs = (ms: number) => `${(ms / 1000).toFixed(1)} s`
