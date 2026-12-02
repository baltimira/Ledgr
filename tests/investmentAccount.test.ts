import { env } from 'cloudflare:workers'
import { beforeEach, describe, expect, it } from 'vitest'
import { createApi } from '../server/api.ts'
import { newId, type DB } from '../server/db.ts'
import { backfillNetWorthSnapshots } from '../server/jobs.ts'
import { listAccountBalances, netWorthAsOf } from '../server/queries.ts'

const db: DB = env.DB
const ISIN = 'IE00B03HCZ61'

async function resetTables() {
  await db.batch([
    db.prepare('DELETE FROM investmentOrders'),
    db.prepare('DELETE FROM fundPrices'),
    db.prepare('DELETE FROM funds'),
    db.prepare('DELETE FROM netWorthSnapshots'),
    db.prepare('DELETE FROM transactions'),
    db.prepare('DELETE FROM transfers'),
    db.prepare('DELETE FROM recurringRules'),
    db.prepare('DELETE FROM accounts'),
  ])
}

beforeEach(resetTables)

async function addAccount(name: string, initialBalanceCents: number) {
  const id = newId()
  await db
    .prepare(
      `INSERT INTO accounts (id, name, icon, initialBalanceCents, createdAt) VALUES (?, ?, 'wallet', ?, '2026-01-01')`,
    )
    .bind(id, name, initialBalanceCents)
    .run()
  return id
}

async function addOrder(kind: string, tradedOn: string, amountCents: number, shareUnits: number) {
  await db
    .prepare(
      `INSERT INTO investmentOrders
         (id, brokerOperationId, isin, kind, tradedOn, settledOn, shareUnits, navMicros, amountCents)
       VALUES (?, ?, ?, ?, ?, ?, ?, 10000000, ?)`,
    )
    .bind(newId(), newId(), ISIN, kind, tradedOn, tradedOn, shareUnits, amountCents)
    .run()
}

async function addPrice(pricedOn: string, navMicros: number) {
  await db
    .prepare(`INSERT INTO fundPrices (isin, pricedOn, navMicros, source) VALUES (?, ?, ?, 'ft')`)
    .bind(ISIN, pricedOn, navMicros)
    .run()
}

function link(accountId: string | null) {
  return createApi().request(
    '/investments/account',
    {
      method: 'PUT',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ accountId }),
    },
    env,
  )
}

async function balanceOf(id: string) {
  return (await listAccountBalances(db, true)).find((a) => a.id === id)!.balanceCents
}

describe('the investments cash account', () => {
  let cash: string
  let bank: string

  beforeEach(async () => {
    cash = await addAccount('MyInvestor', 500_000)
    bank = await addAccount('Bank', 100_000)
    await db.prepare(`INSERT INTO funds (isin, name) VALUES (?, 'World index')`).bind(ISIN).run()
    // 100 shares at €10 for €1,000, then 20 sold for €240; a traspaso moves no cash.
    await addOrder('buy', '2026-02-10', 100_000, 100 * 1e8)
    await addOrder('sell', '2026-03-10', 24_000, 20 * 1e8)
    await addOrder('transferIn', '2026-03-15', 50_000, 5 * 1e8)
    await addPrice('2026-02-10', 10_000_000)
    await addPrice('2026-03-31', 12_000_000)
  })

  it('leaves balances and net worth alone while nothing is linked', async () => {
    expect(await balanceOf(cash)).toBe(500_000)
    expect(await netWorthAsOf(db, '2026-03-31')).toBe(600_000)
  })

  it('draws buys from and pays sells into the linked account only', async () => {
    expect((await link(cash)).status).toBe(200)
    expect(await balanceOf(cash)).toBe(500_000 - 100_000 + 24_000)
    expect(await balanceOf(bank)).toBe(100_000)
  })

  it('counts account cash plus the funds at market value in net worth', async () => {
    await link(cash)
    // 85 shares held at €12.
    expect(await netWorthAsOf(db, '2026-03-31')).toBe(424_000 + 100_000 + 102_000)
    // Before the sell: 100 shares at the €10 price.
    expect(await netWorthAsOf(db, '2026-02-28')).toBe(400_000 + 100_000 + 100_000)
  })

  it('allows one linked account, switching rather than adding', async () => {
    await link(cash)
    await link(bank)
    const linked = (await listAccountBalances(db, true)).filter((a) => a.isInvestmentAccount === 1)
    expect(linked.map((a) => a.id)).toEqual([bank])
    await expect(
      db.prepare('UPDATE accounts SET isInvestmentAccount = 1 WHERE id = ?').bind(cash).run(),
    ).rejects.toThrow()
  })

  it('refuses an archived account', async () => {
    await db.prepare(`UPDATE accounts SET deletedAt = '2026-04-01' WHERE id = ?`).bind(bank).run()
    expect((await link(bank)).status).toBe(400)
  })

  it('unlinks when the linked account is archived', async () => {
    await link(cash)
    await createApi().request(`/accounts/${cash}`, { method: 'DELETE' }, env)
    expect(await balanceOf(cash)).toBe(500_000)
    expect(await netWorthAsOf(db, '2026-03-31')).toBe(100_000)
  })

  it('rebuilds past snapshots as soon as the account is linked', async () => {
    await backfillNetWorthSnapshots(db, '2026-03-31')
    const march = () =>
      db
        .prepare(`SELECT amountCents FROM netWorthSnapshots WHERE capturedOn = '2026-03-01'`)
        .first<{ amountCents: number }>()
    expect((await march())!.amountCents).toBe(600_000)
    await link(cash)
    expect((await march())!.amountCents).toBe(626_000)
  })
})
