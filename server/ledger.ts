import type { DB } from './db.ts'
import { monthBounds, transactionFilter } from './queries.ts'
import type { TotalGroup, TransactionQuery } from '../shared/schemas.ts'

/*
 * Read-side questions an agent asks that the screens answer only visually:
 * one account's movements with a running balance, every balance on a past
 * date, and totals over any filter. All three follow the `accountBalances`
 * view's arithmetic — opening balance, income, expenses, transfers both ways,
 * and buys and sells while the account holds the portfolio's cash — so a
 * statement's closing figure is the balance the app shows.
 */

export type MovementType =
  'income' | 'expense' | 'transferIn' | 'transferOut' | 'investmentBuy' | 'investmentSell'

export interface Movement {
  id: string
  date: string
  type: MovementType
  /** Signed: positive into the account, negative out of it. */
  amountCents: number
  balanceAfterCents: number
  name: string | null
  category: string | null
  /** The other account of a transfer, or the fund of an order. */
  counterparty: string | null
}

export interface Statement {
  accountId: string
  accountName: string
  from: string | null
  to: string | null
  openingBalanceCents: number
  closingBalanceCents: number
  inCents: number
  outCents: number
  movements: Movement[]
  /** Set when the period held more movements than were returned. */
  truncated: boolean
}

const MOVEMENT_LIMIT = 2000

/**
 * Every movement on one account between `from` and `to` (inclusive, either
 * open-ended), oldest first. The opening balance is the account's balance at
 * the end of the day before `from`; ties on a date keep entry order.
 */
export async function accountStatement(
  db: DB,
  accountId: string,
  range: { from?: string; to?: string },
): Promise<Statement | null> {
  const account = await db
    .prepare('SELECT id, name, initialBalanceCents, isInvestmentAccount FROM accounts WHERE id = ?')
    .bind(accountId)
    .first<{ id: string; name: string; initialBalanceCents: number; isInvestmentAccount: number }>()
  if (!account) return null

  // One positional parameter, the account id, reused by every branch.
  const movements = `
    SELECT t.id, t.occurredOn AS date, t.kind AS type,
           CASE t.kind WHEN 'income' THEN t.amountCents ELSE -t.amountCents END AS amountCents,
           t.name, c.name AS category, NULL AS counterparty, t.createdAt
    FROM transactions t LEFT JOIN categories c ON c.id = t.categoryId
    WHERE t.accountId = ?1
    UNION ALL
    SELECT r.id, r.occurredOn, 'transferIn', r.amountCents, r.note, NULL, a.name, r.createdAt
    FROM transfers r JOIN accounts a ON a.id = r.fromAccountId
    WHERE r.toAccountId = ?1
    UNION ALL
    SELECT r.id, r.occurredOn, 'transferOut', -r.amountCents, r.note, NULL, a.name, r.createdAt
    FROM transfers r JOIN accounts a ON a.id = r.toAccountId
    WHERE r.fromAccountId = ?1
    ${
      account.isInvestmentAccount
        ? `UNION ALL
    SELECT o.id, o.tradedOn,
           CASE o.kind WHEN 'buy' THEN 'investmentBuy' ELSE 'investmentSell' END,
           CASE o.kind WHEN 'buy' THEN -o.amountCents ELSE o.amountCents END,
           NULL, NULL, coalesce(f.shortName, f.name), o.createdAt
    FROM investmentOrders o JOIN funds f ON f.isin = o.isin
    WHERE o.kind IN ('buy', 'sell')`
        : ''
    }`

  const before = range.from
    ? await db
        .prepare(`SELECT coalesce(sum(amountCents), 0) AS total FROM (${movements}) WHERE date < ?2`)
        .bind(accountId, range.from)
        .first<{ total: number }>()
    : { total: 0 }

  const conditions: string[] = []
  const params: unknown[] = [accountId]
  if (range.from) {
    params.push(range.from)
    conditions.push(`date >= ?${params.length}`)
  }
  if (range.to) {
    params.push(range.to)
    conditions.push(`date <= ?${params.length}`)
  }
  const { results } = await db
    .prepare(
      `SELECT * FROM (${movements})
       ${conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''}
       ORDER BY date, createdAt
       LIMIT ${MOVEMENT_LIMIT + 1}`,
    )
    .bind(...params)
    .all<Omit<Movement, 'balanceAfterCents'> & { createdAt: string }>()

  const truncated = results.length > MOVEMENT_LIMIT
  const opening = account.initialBalanceCents + (before?.total ?? 0)
  let balance = opening
  let inCents = 0
  let outCents = 0
  const rows: Movement[] = results.slice(0, MOVEMENT_LIMIT).map(({ createdAt: _createdAt, ...row }) => {
    balance += row.amountCents
    if (row.amountCents >= 0) inCents += row.amountCents
    else outCents -= row.amountCents
    return { ...row, balanceAfterCents: balance }
  })

  return {
    accountId: account.id,
    accountName: account.name,
    from: range.from ?? null,
    to: range.to ?? null,
    openingBalanceCents: opening,
    closingBalanceCents: balance,
    inCents,
    outCents,
    movements: rows,
    truncated,
  }
}

export interface BalanceOn {
  id: string
  name: string
  archived: boolean
  holdsInvestmentCash: boolean
  balanceCents: number
}

/** Each account's balance at the end of `date`. */
export async function balancesOn(db: DB, date: string): Promise<BalanceOn[]> {
  const { results } = await db
    .prepare(
      `SELECT a.id, a.name, a.deletedAt, a.isInvestmentAccount,
         a.initialBalanceCents
         + coalesce((SELECT sum(CASE t.kind WHEN 'income' THEN t.amountCents ELSE -t.amountCents END)
                     FROM transactions t WHERE t.accountId = a.id AND t.occurredOn <= ?1), 0)
         + coalesce((SELECT sum(r.amountCents) FROM transfers r
                     WHERE r.toAccountId = a.id AND r.occurredOn <= ?1), 0)
         - coalesce((SELECT sum(r.amountCents) FROM transfers r
                     WHERE r.fromAccountId = a.id AND r.occurredOn <= ?1), 0)
         + CASE WHEN a.isInvestmentAccount = 1 THEN
             coalesce((SELECT sum(CASE o.kind WHEN 'sell' THEN o.amountCents
                                              WHEN 'buy' THEN -o.amountCents ELSE 0 END)
                       FROM investmentOrders o WHERE o.tradedOn <= ?1), 0)
           ELSE 0 END AS balanceCents
       FROM accounts a
       ORDER BY a.deletedAt IS NOT NULL, a.sortOrder, a.name`,
    )
    .bind(date)
    .all<{
      id: string
      name: string
      deletedAt: string | null
      isInvestmentAccount: number
      balanceCents: number
    }>()
  return results.map((r) => ({
    id: r.id,
    name: r.name,
    archived: r.deletedAt !== null,
    holdsInvestmentCash: r.isInvestmentAccount === 1,
    balanceCents: r.balanceCents,
  }))
}

export interface TotalsRow {
  key: string | null
  incomeCents: number
  expenseCents: number
  count: number
}

export interface Totals {
  incomeCents: number
  expenseCents: number
  netCents: number
  count: number
  groups?: (TotalsRow & { netCents: number })[]
}

const GROUP_SQL: Record<Exclude<TotalGroup, 'none'>, string> = {
  category: "coalesce(c.name, 'Uncategorised')",
  name: "coalesce(nullif(t.name, ''), c.name, 'Unnamed')",
  account: 'a.name',
  month: 'substr(t.occurredOn, 1, 7)',
}

/**
 * Income, expenses and their difference over the same filter the transaction
 * list takes. Transfers are excluded by construction: they live in their own
 * table and never count as income or expense.
 */
export async function transactionTotals(
  db: DB,
  query: Pick<TransactionQuery, 'month' | 'from' | 'to' | 'kind' | 'accountId' | 'categoryId' | 'search'>,
  groupBy: TotalGroup,
): Promise<Totals> {
  const { where, params } = transactionFilter(query)
  const from = `FROM transactions t
     JOIN accounts a ON a.id = t.accountId
     LEFT JOIN categories c ON c.id = t.categoryId
     ${where.length ? `WHERE ${where.join(' AND ')}` : ''}`
  const sums = `coalesce(sum(CASE t.kind WHEN 'income' THEN t.amountCents END), 0) AS incomeCents,
     coalesce(sum(CASE t.kind WHEN 'expense' THEN t.amountCents END), 0) AS expenseCents,
     count(*) AS count`

  const overall = await db
    .prepare(`SELECT ${sums} ${from}`)
    .bind(...params)
    .first<TotalsRow>()
  const totals: Totals = {
    incomeCents: overall?.incomeCents ?? 0,
    expenseCents: overall?.expenseCents ?? 0,
    netCents: (overall?.incomeCents ?? 0) - (overall?.expenseCents ?? 0),
    count: overall?.count ?? 0,
  }
  if (groupBy === 'none') return totals

  const key = GROUP_SQL[groupBy]
  const order = groupBy === 'month' ? 'key' : 'expenseCents + incomeCents DESC'
  const { results } = await db
    .prepare(`SELECT ${key} AS key, ${sums} ${from} GROUP BY key ORDER BY ${order}`)
    .bind(...params)
    .all<TotalsRow>()
  totals.groups = results.map((r) => ({ ...r, netCents: r.incomeCents - r.expenseCents }))
  return totals
}

/** A month, or explicit bounds, as the inclusive range the statement takes. */
export function rangeOf(input: { month?: string; from?: string; to?: string }): {
  from?: string
  to?: string
} {
  if (!input.month) return { from: input.from, to: input.to }
  const { start, end } = monthBounds(input.month)
  const last = new Date(`${end}T00:00:00Z`)
  last.setUTCDate(last.getUTCDate() - 1)
  return { from: start, to: last.toISOString().slice(0, 10) }
}
