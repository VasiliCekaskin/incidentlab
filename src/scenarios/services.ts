/**
 * The simulated system: "LabShop", a small fictional online shop.
 * Topology and healthy background log templates shared by every scenario.
 */
import type { LogLevel } from './types'

type Rand = () => number
interface Template {
  level: LogLevel
  render: (r: Rand) => string
}
export interface ServiceDef {
  name: string
  description: string
  owner: string
  dependsOn: string[]
  healthyLogs: Template[]
}

const ms = (r: Rand, lo: number, hi: number) => Math.round(lo + r() * (hi - lo))
const id = (r: Rand, len = 8) =>
  Array.from({ length: len }, () => '0123456789abcdef'[Math.floor(r() * 16)]).join('')
const sku = (r: Rand) => `SKU-${ms(r, 10000, 99999)}`

const http = (method: string, path: (r: Rand) => string, lo: number, hi: number): Template => ({
  level: 'INFO',
  render: (r) => `${method} ${path(r)} 200 ${ms(r, lo, hi)}ms trace=${id(r)}`,
})

export const SERVICES: Record<string, ServiceDef> = {
  'web-frontend': {
    name: 'web-frontend',
    description: 'Server-rendered storefront. Calls catalog-svc, search-svc, checkout-api.',
    owner: 'team-storefront',
    dependsOn: ['catalog-svc', 'search-svc', 'checkout-api'],
    healthyLogs: [
      http('GET', () => '/', 40, 120),
      http('GET', (r) => `/p/${sku(r)}`, 60, 180),
      http('GET', (r) => `/search?q=${['boots', 'lamp', 'mug', 'jacket', 'desk'][Math.floor(r() * 5)]}`, 80, 220),
      { level: 'INFO', render: (r) => `render cache refreshed for ${ms(r, 20, 90)} category pages` },
    ],
  },
  'catalog-svc': {
    name: 'catalog-svc',
    description: 'Product data and prices. Reads redis-cache first, falls back to postgres-main.',
    owner: 'team-catalog',
    dependsOn: ['redis-cache', 'postgres-main'],
    healthyLogs: [
      http('GET', (r) => `/products/${sku(r)}`, 4, 25),
      { level: 'INFO', render: (r) => `cache hit ratio (1m window) ${(0.9 + r() * 0.08).toFixed(2)}` },
      { level: 'DEBUG', render: (r) => `price rules evaluated for ${ms(r, 1, 40)} items` },
    ],
  },
  'search-svc': {
    name: 'search-svc',
    description: 'Product search and ranking. Uses an internal index and postgres-main for user preferences.',
    owner: 'team-discovery',
    dependsOn: ['postgres-main'],
    healthyLogs: [
      http('GET', () => '/search', 20, 70),
      { level: 'INFO', render: (r) => `index segment merge finished in ${ms(r, 200, 900)}ms` },
    ],
  },
  'checkout-api': {
    name: 'checkout-api',
    description: 'Cart, order placement. Calls inventory-svc, payments-gateway, address-svc; writes postgres-main.',
    owner: 'team-checkout',
    dependsOn: ['inventory-svc', 'payments-gateway', 'address-svc', 'postgres-main'],
    healthyLogs: [
      http('POST', () => '/cart/items', 15, 60),
      http('POST', () => '/orders', 120, 380),
      { level: 'INFO', render: (r) => `order ORD-${ms(r, 100000, 999999)} placed total=${ms(r, 9, 400)}.${ms(r, 10, 99)} EUR` },
    ],
  },
  'inventory-svc': {
    name: 'inventory-svc',
    description: 'Stock levels and reservations. Writes postgres-main.',
    owner: 'team-fulfilment',
    dependsOn: ['postgres-main'],
    healthyLogs: [
      http('POST', () => '/reservations', 8, 40),
      http('GET', (r) => `/stock/${sku(r)}`, 3, 18),
      { level: 'INFO', render: (r) => `reservation sweeper released ${ms(r, 0, 12)} expired holds` },
    ],
  },
  'payments-gateway': {
    name: 'payments-gateway',
    description: 'Talks to the external payment provider (PSP) over mutual TLS.',
    owner: 'team-payments',
    dependsOn: ['external:psp'],
    healthyLogs: [
      http('POST', () => '/authorize', 180, 520),
      { level: 'INFO', render: (r) => `psp authorize ok psp_ref=psp_${id(r, 12)} latency=${ms(r, 150, 480)}ms` },
    ],
  },
  'address-svc': {
    name: 'address-svc',
    description: 'Address validation. Calls an external geocoding API (contracted quota: 600 requests/min).',
    owner: 'team-checkout',
    dependsOn: ['external:geocoding'],
    healthyLogs: [
      http('POST', () => '/validate', 60, 160),
      { level: 'INFO', render: (r) => `geocode ok country=${['DE', 'AT', 'NL', 'FR', 'PL'][Math.floor(r() * 5)]} cached=${r() > 0.6}` },
    ],
  },
  'notification-worker': {
    name: 'notification-worker',
    description: 'Sends order e-mails with PDF invoices from a queue. Runs on a VM with a 50 GB disk.',
    owner: 'team-platform',
    dependsOn: ['external:smtp'],
    healthyLogs: [
      { level: 'INFO', render: (r) => `sent order_confirmation to customer #${ms(r, 1000, 99999)} (invoice ${ms(r, 80, 300)} KB)` },
      { level: 'INFO', render: (r) => `queue depth ${ms(r, 0, 15)}` },
    ],
  },
  'redis-cache': {
    name: 'redis-cache',
    description: 'Shared Redis used by catalog-svc and web-frontend sessions.',
    owner: 'team-platform',
    dependsOn: [],
    healthyLogs: [{ level: 'INFO', render: (r) => `keyspace: ${ms(r, 1_100_000, 1_250_000)} keys, evicted_keys(1m)=${ms(r, 0, 20)}` }],
  },
  'postgres-main': {
    name: 'postgres-main',
    description: 'Primary PostgreSQL. max_connections=400.',
    owner: 'team-platform',
    dependsOn: [],
    healthyLogs: [
      { level: 'INFO', render: (r) => `checkpoint complete: wrote ${ms(r, 300, 3000)} buffers` },
      { level: 'INFO', render: (r) => `autovacuum: table "orders" removed ${ms(r, 50, 900)} dead tuples` },
    ],
  },
}

export const SERVICE_NAMES = Object.keys(SERVICES)
