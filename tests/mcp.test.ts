import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { newId, type DB } from '../server/db.ts'
import worker from '../server/index.ts'

const db: DB = env.DB
const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

async function rpc(method: string, params?: unknown, options: { url?: string; token?: string; headers?: Record<string, string> } = {}) {
  const response = await worker.fetch(
    new Request(options.url ?? 'http://localhost:8787/mcp', {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...options.headers },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
    }),
    { ...env, API_TOKEN: options.token },
    ctx,
  )
  return { status: response.status, body: (await response.json()) as { result?: any; error?: any } }
}

const call = async (name: string, args: unknown = {}) => (await rpc('tools/call', { name, arguments: args })).body.result

beforeEach(async () => {
  await db.batch([
    db.prepare('DELETE FROM transactions'),
    db.prepare('DELETE FROM transfers'),
    db.prepare('DELETE FROM recurringRules'),
    db.prepare('DELETE FROM budgets'),
    db.prepare('DELETE FROM categories'),
    db.prepare('DELETE FROM accounts'),
    db.prepare(`INSERT INTO accounts (id, name, icon, initialBalanceCents) VALUES (?, 'BBVA', 'wallet', 100000)`).bind(newId()),
    db.prepare(`INSERT INTO accounts (id, name, icon, initialBalanceCents) VALUES (?, 'Savings', 'wallet', 0)`).bind(newId()),
    db.prepare(`INSERT INTO categories (id, name, icon, kind) VALUES (?, 'Groceries', 'tag', 'expense')`).bind(newId()),
    db.prepare(`INSERT INTO categories (id, name, icon, kind) VALUES (?, 'Salary', 'tag', 'income')`).bind(newId()),
  ])
})

describe('the MCP server', () => {
  it('negotiates the protocol and lists its tools', async () => {
    const init = await rpc('initialize', { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 't', version: '1' } })
    expect(init.body.result.protocolVersion).toBe('2025-06-18')
    expect(init.body.result.capabilities.tools).toBeDefined()
    const { body } = await rpc('tools/list')
    const names = body.result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(expect.arrayContaining(['add_transaction', 'list_accounts', 'search_transactions']))
    expect(body.result.tools[0].inputSchema.type).toBe('object')
  })

  it('adds an expense by account and category name, in euros', async () => {
    const result = await call('add_transaction', {
      kind: 'expense',
      amount: 12.4,
      account: 'bbva',
      category: 'groceries',
      name: 'Mercadona',
      date: '2026-11-03',
    })
    expect(result.isError).toBeUndefined()
    const row = await db.prepare('SELECT amountCents, name, occurredOn FROM transactions').first()
    expect(row).toEqual({ amountCents: 1240, name: 'Mercadona', occurredOn: '2026-11-03' })
    const accounts = await call('list_accounts')
    expect(accounts.structuredContent.items.find((a: { name: string }) => a.name === 'BBVA').balance).toBe(987.6)
  })

  it('names the options when an account does not exist', async () => {
    const result = await call('add_transaction', { kind: 'expense', amount: 5, account: 'Revolut' })
    expect(result.isError).toBe(true)
    expect(result.content[0].text).toContain('BBVA, Savings')
  })

  it('refuses a category of the other kind', async () => {
    const result = await call('add_transaction', { kind: 'expense', amount: 5, account: 'BBVA', category: 'Salary' })
    expect(result.isError).toBe(true)
  })

  it('records transfers, which stay out of income and expenses', async () => {
    await call('add_transfer', { amount: 200, from: 'BBVA', to: 'Savings', date: '2026-11-04' })
    const summary = await call('month_summary', { month: '2026-11' })
    expect(summary.structuredContent.expenses).toBe(0)
    expect(summary.structuredContent.netWorth).toBe(1000)
  })

  it('rejects input its schema refuses', async () => {
    const result = await call('add_transaction', { kind: 'expense', amount: -3, account: 'BBVA' })
    expect(result.isError).toBe(true)
  })

  it('requires the access key on a deployed server', async () => {
    const remote = 'https://ledgr-api.example.workers.dev/mcp'
    expect((await rpc('tools/list', undefined, { url: remote, token: 'k' })).status).toBe(401)
    const authed = await rpc('tools/list', undefined, { url: remote, token: 'k', headers: { authorization: 'Bearer k' } })
    expect(authed.status).toBe(200)
  })

  it('refuses requests from a foreign web page', async () => {
    const { status } = await rpc('tools/list', undefined, { headers: { origin: 'https://evil.example' } })
    expect(status).toBe(403)
  })
})
