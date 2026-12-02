import { execFileSync } from 'node:child_process'
import fs from 'node:fs'

/*
 * Copies the production D1 database into local D1, so `npm run dev` shows
 * real data while nothing done locally can reach production.
 *
 * Reads table by table through `wrangler d1 execute --remote` rather than
 * `wrangler d1 export`: export downloads from an R2 storage host that some
 * networks block, while execute goes through the same API as everything else.
 *
 *   npm run db:pull               dump production, then load it into local
 *   npm run db:pull -- --dump-only  write the dump to backups/ and stop
 *
 * Needs wrangler.prod.toml (gitignored): wrangler.toml with the real
 * database_id. Local must be migrated at least as far as production, since
 * the dump is data only and names its columns explicitly.
 */

const CONFIG = 'wrangler.prod.toml'
const LOCAL = ['--local', '--persist-to=.wrangler/state']
const dumpOnly = process.argv.includes('--dump-only')

if (!fs.existsSync(CONFIG)) {
  console.error(`[db:pull] ${CONFIG} is missing — copy wrangler.toml and set the real database_id.`)
  process.exit(1)
}

function wrangler(args: string[]): string {
  return execFileSync('npx', ['wrangler', ...args], {
    encoding: 'utf8',
    maxBuffer: 256 * 1024 * 1024,
    stdio: ['ignore', 'pipe', 'inherit'],
  })
}

function remote<T>(sql: string): T[] {
  const out = wrangler(['d1', 'execute', 'ledgr', '--remote', '-c', CONFIG, '--json', '--command', sql])
  const parsed = JSON.parse(out) as { results: T[] }[]
  return parsed[0]!.results
}

function literal(value: unknown): string {
  if (value === null || value === undefined) return 'NULL'
  if (typeof value === 'number') return String(value)
  if (typeof value === 'boolean') return value ? '1' : '0'
  return `'${String(value).replace(/'/g, "''")}'`
}

const tables = remote<{ name: string }>(
  `SELECT name FROM sqlite_master
   WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT LIKE '_cf_%' AND name != 'd1_migrations'
   ORDER BY name`,
).map((t) => t.name)

const lines = ['PRAGMA defer_foreign_keys = true;']
for (const table of tables) lines.push(`DELETE FROM "${table}";`)

const counts: Record<string, number> = {}
for (const table of tables) {
  const rows = remote<Record<string, unknown>>(`SELECT * FROM "${table}"`)
  counts[table] = rows.length
  if (rows.length === 0) continue
  const columns = Object.keys(rows[0]!)
  const head = `INSERT INTO "${table}" (${columns.map((c) => `"${c}"`).join(', ')}) VALUES`
  for (let i = 0; i < rows.length; i += 100) {
    const values = rows
      .slice(i, i + 100)
      .map((row) => `(${columns.map((c) => literal(row[c])).join(', ')})`)
      .join(',\n')
    lines.push(`${head}\n${values};`)
  }
}

fs.mkdirSync('backups', { recursive: true })
const stamp = new Date().toISOString().replace(/[:T]/g, '-').slice(0, 16)
const file = `backups/prod-${stamp}.sql`
fs.writeFileSync(file, `${lines.join('\n')}\n`)
console.log(`[db:pull] wrote ${file}`, counts)

if (!dumpOnly) {
  wrangler(['d1', 'migrations', 'apply', 'ledgr', ...LOCAL])
  wrangler(['d1', 'execute', 'ledgr', ...LOCAL, '--yes', `--file=${file}`])
  console.log('[db:pull] loaded into local D1 — restart `npm run dev` if it is running')
}
