import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { newId, type DB } from '../server/db.ts'
import worker from '../server/index.ts'
import type { McpStatus } from '../shared/types.ts'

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

  it('reports itself to the app, behind the same key', async () => {
    const status = (token?: string, headers?: Record<string, string>) =>
      worker.fetch(new Request('http://localhost:8787/api/mcp', { headers }), { ...env, API_TOKEN: token }, ctx)
    expect((await status('k')).status).toBe(401)
    const keyed = (await (await status('k', { authorization: 'Bearer k' })).json()) as McpStatus
    const open = (await (await status()).json()) as McpStatus
    expect([keyed.requiresKey, open.requiresKey]).toEqual([true, false])
    const served = (await rpc('tools/list')).body.result.tools.map((t: { name: string }) => t.name)
    expect(keyed.tools.map((t) => t.name)).toEqual(served)
    const access = Object.fromEntries(keyed.tools.map((t) => [t.name, t.access]))
    expect(access).toMatchObject({ list_accounts: 'read', add_transaction: 'write', delete_transaction: 'delete' })
  })

  it('refuses requests from a foreign web page', async () => {
    const { status } = await rpc('tools/list', undefined, { headers: { origin: 'https://evil.example' } })
    expect(status).toBe(403)
  })

  it('covers every write the app makes', async () => {
    const names = (await rpc('tools/list')).body.result.tools.map((t: { name: string }) => t.name)
    expect(names).toEqual(
      expect.arrayContaining([
        'update_transaction', 'search_transfers', 'update_transfer', 'delete_transfer',
        'create_account', 'update_account', 'archive_account', 'restore_account',
        'create_category', 'update_category', 'archive_category', 'restore_category',
        'set_budget', 'remove_budget', 'list_recurring', 'create_recurring', 'update_recurring',
        'delete_recurring', 'list_funds', 'list_investment_orders', 'add_investment_orders',
        'set_investment_targets', 'rename_fund', 'set_investment_cash_account', 'refresh_fund_prices',
        'monthly_totals', 'category_totals', 'net_worth_history',
      ]),
    )
  })

  it('manages accounts, and reconciles a balance through the opening balance', async () => {
    expect((await call('create_account', { name: 'Revolut', icon: 'credit-card', openingBalance: 50 })).isError).toBeUndefined()
    await call('add_transaction', { kind: 'expense', amount: 20, account: 'Revolut' })
    const updated = await call('update_account', { account: 'revolut', name: 'Revolut EUR', balance: 100 })
    expect(updated.structuredContent).toEqual({ name: 'Revolut EUR', balance: 100, openingBalance: 120 })

    expect((await call('create_account', { name: 'X', icon: 'not-an-icon' })).isError).toBe(true)

    await call('archive_account', { account: 'Revolut EUR' })
    const live = (await call('list_accounts')).structuredContent.items.map((a: { name: string }) => a.name)
    expect(live).not.toContain('Revolut EUR')
    await call('restore_account', { account: 'Revolut EUR' })
    const back = (await call('list_accounts')).structuredContent.items.map((a: { name: string }) => a.name)
    expect(back).toContain('Revolut EUR')
  })

  it('manages categories and budgets', async () => {
    await call('create_category', { kind: 'expense', name: 'Rent', icon: 'house' })
    await call('update_category', { category: 'rent', name: 'Housing' })
    await call('set_budget', { category: 'Housing', amount: 900 })
    await call('add_transaction', { kind: 'expense', amount: 850, account: 'BBVA', category: 'Housing', date: '2026-11-01' })
    const status = await call('budget_status', { month: '2026-11' })
    expect(status.structuredContent.items).toEqual([{ category: 'Housing', budget: 900, spent: 850, left: 50 }])
    await call('remove_budget', { category: 'Housing' })
    expect((await call('budget_status', { month: '2026-11' })).structuredContent.items).toEqual([])

    await call('archive_category', { category: 'Housing' })
    const result = await call('add_transaction', { kind: 'expense', amount: 1, account: 'BBVA', category: 'Housing' })
    expect(result.isError).toBe(true)
    await call('restore_category', { category: 'Housing' })
  })

  it('edits an expense without changing its kind, and clears its category', async () => {
    const added = await call('add_transaction', { kind: 'expense', amount: 5, account: 'BBVA', category: 'Groceries' })
    const edited = await call('update_transaction', { id: added.structuredContent.id, amount: 7.5, category: '', name: 'Bakery' })
    expect(edited.structuredContent).toMatchObject({ amount: 7.5, category: null, name: 'Bakery' })
    const wrongKind = await call('update_transaction', { id: added.structuredContent.id, category: 'Salary' })
    expect(wrongKind.isError).toBe(true)
  })

  it('edits and deletes transfers, and refuses one account on both sides', async () => {
    const added = await call('add_transfer', { amount: 10, from: 'BBVA', to: 'Savings', date: '2026-11-04' })
    const id = added.structuredContent.id
    expect((await call('update_transfer', { id, to: 'BBVA' })).isError).toBe(true)
    expect((await call('update_transfer', { id, amount: 15, note: 'rainy day' })).structuredContent).toMatchObject({
      amount: 15,
      note: 'rainy day',
    })
    expect((await call('search_transfers', { month: '2026-11' })).structuredContent.total).toBe(1)
    await call('delete_transfer', { id })
    expect((await call('search_transfers', { month: '2026-11' })).structuredContent.total).toBe(0)
  })

  it('creates, pauses and deletes a recurring series', async () => {
    const created = await call('create_recurring', {
      kind: 'income', amount: 2000, account: 'BBVA', category: 'Salary', name: 'Payroll',
      frequency: 'monthly', startDate: '2099-01-28',
    })
    expect(created.structuredContent.nextOn).toBe('2099-01-28')
    const id = created.structuredContent.id
    expect((await call('update_recurring', { id, active: false })).structuredContent.active).toBe(false)
    await call('delete_recurring', { id })
    expect((await call('list_recurring')).structuredContent.items).toEqual([])
  })

  it('adds investment orders from exact decimals, once', async () => {
    await db.batch([db.prepare('DELETE FROM fundPrices'), db.prepare('DELETE FROM investmentOrders'), db.prepare('DELETE FROM funds')])
    const order = {
      operationId: '202611020092827', isin: 'IE00B03HCZ61', fundName: 'Vanguard Global Stock Index',
      kind: 'buy', tradedOn: '2026-11-02', shares: '1.23456789', price: '48.123456', amount: '59.41',
    }
    const first = await call('add_investment_orders', { orders: [order] })
    expect(first.structuredContent).toEqual({ inserted: 1, skipped: 0, newFunds: 1 })
    const again = await call('add_investment_orders', { orders: [order] })
    expect(again.structuredContent).toMatchObject({ inserted: 0, skipped: 1 })
    const row = await db.prepare('SELECT shareUnits, navMicros, amountCents FROM investmentOrders').first()
    expect(row).toEqual({ shareUnits: 123456789, navMicros: 48123456, amountCents: 5941 })

    await call('rename_fund', { fund: 'IE00B03HCZ61', shortName: 'Global' })
    const targets = await call('set_investment_targets', { targets: [{ fund: 'global', percent: 60 }] })
    expect(targets.structuredContent.items).toEqual([{ fund: 'Global', targetPercent: 60 }])
    expect((await call('set_investment_targets', { targets: [{ fund: 'global', percent: 120 }] })).isError).toBe(true)
  })

  describe('ledger reads', () => {
    beforeEach(async () => {
      await db.batch([db.prepare('DELETE FROM fundPrices'), db.prepare('DELETE FROM investmentOrders'), db.prepare('DELETE FROM funds')])
      await call('add_transaction', { kind: 'income', amount: 2000, account: 'BBVA', category: 'Salary', date: '2026-10-28' })
      await call('add_transaction', { kind: 'expense', amount: 40.5, account: 'BBVA', category: 'Groceries', name: 'Mercadona', date: '2026-11-03' })
      await call('add_transaction', { kind: 'expense', amount: 9.5, account: 'BBVA', name: 'Mercadona', date: '2026-11-10' })
      await call('add_transfer', { amount: 300, from: 'BBVA', to: 'Savings', date: '2026-11-05' })
      await call('add_transfer', { amount: 50, from: 'Savings', to: 'BBVA', date: '2026-11-20' })
    })

    it('a statement walks from the opening balance to the balance the app shows', async () => {
      const all = (await call('account_statement', { account: 'BBVA' })).structuredContent
      const shown = (await call('list_accounts')).structuredContent.items.find((a: { name: string }) => a.name === 'BBVA')
      expect(all.openingBalance).toBe(1000)
      expect(all.closingBalance).toBe(shown.balance)
      expect(all.closingBalance).toBe(1000 + 2000 - 40.5 - 9.5 - 300 + 50)
      expect(all.movements.map((m: { type: string }) => m.type)).toEqual([
        'income', 'expense', 'transferOut', 'expense', 'transferIn',
      ])
      expect(all.movements[2]).toMatchObject({ amount: -300, counterparty: 'Savings', balanceAfter: 2659.5 })

      const november = (await call('account_statement', { account: 'bbva', month: '2026-11' })).structuredContent
      expect(november.openingBalance).toBe(3000)
      expect(november.totalIn).toBe(50)
      expect(november.totalOut).toBe(350)
      expect(november.closingBalance).toBe(all.closingBalance)
    })

    it('includes fund buys and sells on the linked investment account', async () => {
      await call('add_investment_orders', {
        orders: [
          { operationId: 'op1', isin: 'IE00B03HCZ61', fundName: 'Global', kind: 'buy', tradedOn: '2026-11-12', shares: '2', price: '50', amount: '100' },
          { operationId: 'op2', isin: 'IE00B03HCZ61', fundName: 'Global', kind: 'transferIn', tradedOn: '2026-11-13', shares: '1', price: '50', amount: '50' },
        ],
      })
      await call('set_investment_cash_account', { account: 'Savings' })
      const statement = (await call('account_statement', { account: 'Savings' })).structuredContent
      const shown = (await call('list_accounts')).structuredContent.items.find((a: { name: string }) => a.name === 'Savings')
      expect(statement.movements.map((m: { type: string }) => m.type)).toEqual(['transferIn', 'investmentBuy', 'transferOut'])
      expect(statement.closingBalance).toBe(shown.balance)
      expect(statement.closingBalance).toBe(300 - 100 - 50)
    })

    it('gives every balance on a past date', async () => {
      const result = (await call('balances_on', { date: '2026-11-05' })).structuredContent
      expect(result.accounts).toEqual([
        { name: 'BBVA', balance: 2659.5 },
        { name: 'Savings', balance: 300 },
      ])
      expect(result.total).toBe(2959.5)
    })

    it('totals income and expenses, leaving transfers out, grouped on request', async () => {
      const november = (await call('totals', { month: '2026-11' })).structuredContent
      expect(november).toEqual({ income: 0, expenses: 50, net: -50, count: 2 })

      const byName = (await call('totals', { kind: 'expense', groupBy: 'name' })).structuredContent
      expect(byName.groups).toEqual([{ name: 'Mercadona', income: 0, expenses: 50, net: -50, count: 2 }])

      const byMonth = (await call('totals', { groupBy: 'month' })).structuredContent
      expect(byMonth.groups.map((g: { month: string; net: number }) => [g.month, g.net])).toEqual([
        ['2026-10', 2000],
        ['2026-11', -50],
      ])
    })

    it('pages through search results', async () => {
      const first = (await call('search_transactions', { limit: 2 })).structuredContent
      expect(first).toMatchObject({ total: 3, hasMore: true })
      const rest = (await call('search_transactions', { limit: 2, offset: 2 })).structuredContent
      expect(rest.hasMore).toBe(false)
      expect(rest.rows).toHaveLength(1)
    })
  })
})

