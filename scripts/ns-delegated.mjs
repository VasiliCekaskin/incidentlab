/**
 * Exit 0 if <domain> is delegated to exactly the given name servers (as seen
 * by public resolvers), 1 otherwise. Used by scripts/deploy.sh to decide
 * whether the custom domain (certificate + alias records) can be attached.
 *
 *   node scripts/ns-delegated.mjs incidentlab.cekask.in "ns-1.awsdns-1.org ns-2…"
 */
import { Resolver } from 'node:dns/promises'

const [domain, ...rest] = process.argv.slice(2)
const norm = (s) => s.toLowerCase().replace(/\.$/, '')
const expected = new Set(rest.flatMap((s) => s.split(/[\s,]+/)).filter(Boolean).map(norm))
if (!domain || expected.size === 0) {
  console.error('usage: ns-delegated.mjs <domain> <name servers…>')
  process.exit(2)
}

const resolver = new Resolver({ timeout: 5000, tries: 2 })
resolver.setServers(['1.1.1.1', '8.8.8.8'])
try {
  const got = (await resolver.resolveNs(domain)).map(norm)
  const ok = got.length > 0 && got.every((ns) => expected.has(ns))
  console.error(`NS ${domain}: ${got.join(' ') || '(none)'} → ${ok ? 'delegated' : 'not delegated to this zone'}`)
  process.exit(ok ? 0 : 1)
} catch (e) {
  console.error(`NS ${domain}: ${e.code ?? e.message} → not delegated`)
  process.exit(1)
}
