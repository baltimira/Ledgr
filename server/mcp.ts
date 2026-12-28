import { z } from 'zod'
import { today } from './db.ts'
import { ICON_NAMES } from '../shared/icons.ts'
import { ORDER_KINDS, FREQUENCIES } from '../shared/schemas.ts'
import { parseScaledDecimal } from '../shared/brokerOrders.ts'
import type { McpToolSummary } from '../shared/types.ts'

/*
 * A Model Context Protocol server over Streamable HTTP, stateless and JSON-only:
 * every POST is one JSON-RPC exchange, no session and no SSE stream. That is
 * all tools need, and it runs in a Worker with no extra dependency.
 *
 * Tools are thin adapters over the app's own HTTP API (`callApi`), not over the
 * queries underneath it, so every rule the API enforces — amount limits,
 * archived accounts, a category matching its transaction's kind — holds for
 * an agent exactly as it does for the app. Amounts are euros in and out, and
 * accounts and categories are named rather than referenced by id, because
 * that is what a person says to Claude.
 */

export type CallApi = (path: string, init?: { method?: string; body?: unknown }) => Promise<Response>

const PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26']
const SERVER_INFO = { name: 'ledgr', title: 'Ledgr', version: '1.0.0' }
const INSTRUCTIONS =
  'Ledgr is a single-user personal expense tracker in euros. Amounts are euros (12.40), dates are YYYY-MM-DD, ' +
  'months are YYYY-MM. Refer to accounts and categories by name. Call list_accounts and list_categories ' +
  'before adding entries if you are unsure which names exist. Transfers between accounts are not income or ' +
  'expenses: use add_transfer for them. Archiving an account or category hides it from new entries but keeps ' +
  'its history; restore_* brings it back. Edits to a recurring series affect future postings only. ' +
  'For sums use totals rather than adding up search results; to see how an account reached its balance use ' +
  'account_statement; for balances on a past date use balances_on. Searches return a page: pass offset to ' +
  'read the rest while hasMore is true.'

class ToolError extends Error {}

const euros = (cents: number) => Math.round(cents) / 100
const toCents = (amount: number) => Math.round(amount * 100)

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
const month = z.string().regex(/^\d{4}-\d{2}$/, 'Expected YYYY-MM')
const amount = z.number().positive().describe('Amount in euros, always positive, e.g. 12.4')
const iconName = z.enum(ICON_NAMES).describe('Icon name')
const decimal = z
  .union([
    z.string().regex(/^\d+(\.\d+)?$/, 'Expected a plain decimal such as 12.345'),
    z.number().positive(),
  ])

async function json<T>(response: Response): Promise<T> {
  const payload = (await response.json().catch(() => null)) as T & { error?: string }
  if (!response.ok) throw new ToolError(payload?.error ?? `The API answered ${response.status}`)
  return payload
}

interface Named {
  id: string
  name: string
}

/** An id, or a name matched without regard to case. Lists the options when nothing matches. */
function resolve<T extends Named>(rows: T[], value: string, what: string): T {
  const needle = value.trim().toLowerCase()
  const found = rows.find((r) => r.id === value) ?? rows.find((r) => r.name.toLowerCase() === needle)
  if (found) return found
  const options = rows.map((r) => r.name).join(', ') || 'none'
  throw new ToolError(`No ${what} called "${value}". Options: ${options}`)
}

interface AccountRow extends Named {
  balanceCents: number
  isInvestmentAccount: number
}
interface CategoryRow extends Named {
  kind: 'expense' | 'income'
}

interface ArchivableRow extends Named {
  icon: string
  deletedAt: string | null
}
interface FundRow {
  isin: string
  name: string
  shortName: string | null
  targetBps: number
}

const accountsOf = async (call: CallApi, includeDeleted = false) =>
  json<(AccountRow & ArchivableRow & { initialBalanceCents: number })[]>(
    await call(`/accounts${includeDeleted ? '?includeDeleted=true' : ''}`),
  )
const categoriesOf = async (call: CallApi, kind?: string, includeDeleted = false) => {
  const params = new URLSearchParams()
  if (kind) params.set('kind', kind)
  if (includeDeleted) params.set('includeDeleted', 'true')
  return json<(CategoryRow & ArchivableRow)[]>(await call(`/categories?${params}`))
}
const fundsOf = async (call: CallApi) => json<FundRow[]>(await call('/investments/funds'))

/** A fund by ISIN, full name or short name, without regard to case. */
function resolveFund(funds: FundRow[], value: string): FundRow {
  const needle = value.trim().toLowerCase()
  const found = funds.find(
    (f) =>
      f.isin.toLowerCase() === needle ||
      f.name.toLowerCase() === needle ||
      f.shortName?.toLowerCase() === needle,
  )
  if (found) return found
  throw new ToolError(
    `No fund matches "${value}". Funds: ${funds.map((f) => `${f.shortName ?? f.name} (${f.isin})`).join(', ') || 'none'}`,
  )
}

const ok200 = async (response: Response) => {
  await json(response)
}

interface Tool<S extends z.ZodType> {
  name: string
  title: string
  description: string
  input: S
  readOnly: boolean
  destructive?: boolean
  run: (args: z.infer<S>, call: CallApi) => Promise<unknown>
}

const tool = <S extends z.ZodType>(definition: Tool<S>) => definition

const TOOLS = [
  tool({
    name: 'list_accounts',
    title: 'List accounts',
    description: 'Accounts with their current balance in euros. Archived ones only when asked for.',
    input: z.object({ includeArchived: z.boolean().default(false) }),
    readOnly: true,
    run: async ({ includeArchived }, call) =>
      (await accountsOf(call, includeArchived)).map((a) => ({
        name: a.name,
        icon: a.icon,
        balance: euros(a.balanceCents),
        openingBalance: euros(a.initialBalanceCents),
        holdsInvestmentCash: a.isInvestmentAccount === 1,
        ...(includeArchived ? { archived: a.deletedAt !== null } : {}),
      })),
  }),

  tool({
    name: 'list_categories',
    title: 'List categories',
    description:
      'Categories. Expense and income categories are separate lists. Archived ones only when asked for.',
    input: z.object({
      kind: z.enum(['expense', 'income']).optional(),
      includeArchived: z.boolean().default(false),
    }),
    readOnly: true,
    run: async ({ kind, includeArchived }, call) =>
      (await categoriesOf(call, kind, includeArchived)).map((c) => ({
        name: c.name,
        kind: c.kind,
        icon: c.icon,
        ...(includeArchived ? { archived: c.deletedAt !== null } : {}),
      })),
  }),

  tool({
    name: 'add_transaction',
    title: 'Add an expense or income',
    description:
      'Records one expense or income. `name` is what the entry is recognised by, such as the shop ' +
      '("Mercadona") or the source ("Salary"). Defaults to today.',
    input: z.object({
      kind: z.enum(['expense', 'income']),
      amount,
      account: z.string().describe('Account name'),
      category: z.string().optional().describe('Category name of the same kind; omit for uncategorised'),
      name: z.string().max(80).optional(),
      icon: iconName.optional().describe('Icon for this entry; defaults to its category icon'),
      date: isoDate.optional(),
    }),
    readOnly: false,
    run: async (args, call) => {
      const account = resolve(await accountsOf(call), args.account, 'account')
      const category = args.category
        ? resolve(await categoriesOf(call, args.kind), args.category, `${args.kind} category`)
        : null
      const row = await json<{ id: string }>(
        await call('/transactions', {
          method: 'POST',
          body: {
            kind: args.kind,
            occurredOn: args.date ?? today(),
            amountCents: toCents(args.amount),
            accountId: account.id,
            categoryId: category?.id ?? null,
            name: args.name ?? null,
            icon: args.icon ?? null,
          },
        }),
      )
      return {
        id: row.id,
        saved: `${args.kind} of €${args.amount.toFixed(2)} on ${args.date ?? today()}, ${account.name}${category ? `, ${category.name}` : ''}${args.name ? `, "${args.name}"` : ''}`,
      }
    },
  }),

  tool({
    name: 'add_transfer',
    title: 'Move money between accounts',
    description: 'Records a transfer between two accounts. Transfers never count as income or expense.',
    input: z.object({
      amount,
      from: z.string().describe('Account name the money leaves'),
      to: z.string().describe('Account name the money arrives in'),
      date: isoDate.optional(),
      note: z.string().max(280).optional(),
    }),
    readOnly: false,
    run: async (args, call) => {
      const accounts = await accountsOf(call)
      const from = resolve(accounts, args.from, 'account')
      const to = resolve(accounts, args.to, 'account')
      const row = await json<{ id: string }>(
        await call('/transfers', {
          method: 'POST',
          body: {
            occurredOn: args.date ?? today(),
            amountCents: toCents(args.amount),
            fromAccountId: from.id,
            toAccountId: to.id,
            note: args.note ?? null,
          },
        }),
      )
      return { id: row.id, saved: `€${args.amount.toFixed(2)} from ${from.name} to ${to.name}` }
    },
  }),

  tool({
    name: 'search_transactions',
    title: 'Search expenses and income',
    description:
      'Expenses and income, newest first. Filter by month, a date range, kind, account, category or ' +
      'text in the name. Transfers are not included.',
    input: z.object({
      month: month.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
      kind: z.enum(['expense', 'income']).optional(),
      account: z.string().optional(),
      category: z.string().optional(),
      search: z.string().max(120).optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0).describe('Rows to skip, for the next page'),
    }),
    readOnly: true,
    run: async (args, call) => {
      const params = new URLSearchParams({ limit: String(args.limit), offset: String(args.offset) })
      for (const key of ['month', 'from', 'to', 'kind', 'search'] as const) {
        if (args[key]) params.set(key, args[key])
      }
      if (args.account) params.set('accountId', resolve(await accountsOf(call), args.account, 'account').id)
      if (args.category) {
        params.set('categoryId', resolve(await categoriesOf(call, args.kind), args.category, 'category').id)
      }
      const page = await json<{
        rows: {
          id: string
          kind: string
          occurredOn: string
          amountCents: number
          name: string | null
          categoryName: string | null
          accountName: string
        }[]
        total: number
      }>(await call(`/transactions?${params}`))
      return {
        total: page.total,
        hasMore: args.offset + page.rows.length < page.total,
        rows: page.rows.map((r) => ({
          id: r.id,
          date: r.occurredOn,
          kind: r.kind,
          amount: euros(r.amountCents),
          name: r.name,
          category: r.categoryName,
          account: r.accountName,
        })),
      }
    },
  }),

  tool({
    name: 'delete_transaction',
    title: 'Delete an expense or income',
    description:
      'Permanently deletes one expense or income by id (from search_transactions or add_transaction).',
    input: z.object({ id: z.string().min(1) }),
    readOnly: false,
    destructive: true,
    run: async ({ id }, call) => {
      await json(await call(`/transactions/${encodeURIComponent(id)}`, { method: 'DELETE' }))
      return { deleted: id }
    },
  }),

  tool({
    name: 'month_summary',
    title: 'Month summary',
    description:
      "A month's income, expenses, balance and net worth, plus expenses by category. Defaults to this month.",
    input: z.object({ month: month.optional() }),
    readOnly: true,
    run: async (args, call) => {
      const m = args.month ?? today().slice(0, 7)
      const [summary, byCategory] = await Promise.all([
        call(`/analytics/summary?month=${m}`).then((r) =>
          json<{
            netWorthCents: number
            monthIncomeCents: number
            monthExpenseCents: number
            monthBalanceCents: number
          }>(r),
        ),
        call(`/analytics/by-category?month=${m}&kind=expense`).then((r) =>
          json<{ categoryName: string; totalCents: number }[]>(r),
        ),
      ])
      return {
        month: m,
        income: euros(summary.monthIncomeCents),
        expenses: euros(summary.monthExpenseCents),
        balance: euros(summary.monthBalanceCents),
        netWorth: euros(summary.netWorthCents),
        expensesByCategory: byCategory.map((c) => ({
          category: c.categoryName,
          amount: euros(c.totalCents),
        })),
      }
    },
  }),

  tool({
    name: 'budget_status',
    title: 'Budget status',
    description:
      'Each budgeted expense category with its monthly limit and what has been spent. Defaults to this month.',
    input: z.object({ month: month.optional() }),
    readOnly: true,
    run: async (args, call) => {
      const m = args.month ?? today().slice(0, 7)
      const rows = await json<{ categoryName: string; budgetCents: number; spentCents: number }[]>(
        await call(`/analytics/budget-status?month=${m}`),
      )
      return rows.map((r) => ({
        category: r.categoryName,
        budget: euros(r.budgetCents),
        spent: euros(r.spentCents),
        left: euros(r.budgetCents - r.spentCents),
      }))
    },
  }),

  tool({
    name: 'portfolio',
    title: 'Investment portfolio',
    description: 'Fund portfolio value, contributions, gain and each holding.',
    input: z.object({}),
    readOnly: true,
    run: async (_args, call) => {
      const [summary, holdings] = await Promise.all([
        call('/investments/summary').then((r) =>
          json<{
            valueCents: number
            contributedCents: number
            gainCents: number
            gainPercent: number | null
            linkedAccount: { name: string; balanceCents: number } | null
          }>(r),
        ),
        call('/investments/holdings').then((r) =>
          json<
            {
              name: string
              shortName: string | null
              valueCents: number
              gainCents: number
              weightBps: number
            }[]
          >(r),
        ),
      ])
      return {
        value: euros(summary.valueCents),
        contributed: euros(summary.contributedCents),
        gain: euros(summary.gainCents),
        gainPercent: summary.gainPercent === null ? null : Math.round(summary.gainPercent * 100) / 100,
        cashAccount: summary.linkedAccount
          ? { name: summary.linkedAccount.name, balance: euros(summary.linkedAccount.balanceCents) }
          : null,
        holdings: holdings.map((h) => ({
          fund: h.shortName ?? h.name,
          value: euros(h.valueCents),
          gain: euros(h.gainCents),
          weightPercent: h.weightBps / 100,
        })),
      }
    },
  }),

  /* ------------------------------------------------------------ edits --- */

  tool({
    name: 'update_transaction',
    title: 'Edit an expense or income',
    description:
      'Changes fields of one expense or income by id. Only the fields given change. Its kind cannot change: ' +
      'delete it and add it again instead. Pass category as an empty string to make it uncategorised.',
    input: z.object({
      id: z.string().min(1),
      amount: amount.optional(),
      date: isoDate.optional(),
      account: z.string().optional(),
      category: z.string().optional(),
      name: z.string().max(80).optional().describe('Empty string clears it'),
      icon: iconName.nullable().optional().describe('null resets it to the category icon'),
    }),
    readOnly: false,
    run: async (args, call) => {
      const current = await json<{ kind: 'expense' | 'income' }>(
        await call(`/transactions/${encodeURIComponent(args.id)}`),
      )
      const patch: Record<string, unknown> = {}
      if (args.amount !== undefined) patch.amountCents = toCents(args.amount)
      if (args.date) patch.occurredOn = args.date
      if (args.account) patch.accountId = resolve(await accountsOf(call, true), args.account, 'account').id
      if (args.category !== undefined) {
        patch.categoryId = args.category
          ? resolve(await categoriesOf(call, current.kind, true), args.category, `${current.kind} category`)
              .id
          : null
      }
      if (args.name !== undefined) patch.name = args.name.trim() || null
      if (args.icon !== undefined) patch.icon = args.icon
      const row = await json<{
        id: string
        occurredOn: string
        amountCents: number
        accountName: string
        categoryName: string | null
        name: string | null
      }>(await call(`/transactions/${encodeURIComponent(args.id)}`, { method: 'PATCH', body: patch }))
      return {
        id: row.id,
        date: row.occurredOn,
        amount: euros(row.amountCents),
        account: row.accountName,
        category: row.categoryName,
        name: row.name,
      }
    },
  }),

  /* -------------------------------------------------------- transfers --- */

  tool({
    name: 'search_transfers',
    title: 'Search transfers',
    description:
      'Transfers between accounts, newest first. Filter by month, date range, account or note text.',
    input: z.object({
      month: month.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
      account: z.string().optional().describe('Either side of the transfer'),
      search: z.string().max(120).optional(),
      limit: z.number().int().min(1).max(200).default(50),
      offset: z.number().int().min(0).default(0).describe('Rows to skip, for the next page'),
    }),
    readOnly: true,
    run: async (args, call) => {
      const params = new URLSearchParams({ limit: String(args.limit), offset: String(args.offset) })
      for (const key of ['month', 'from', 'to', 'search'] as const) {
        if (args[key]) params.set(key, args[key])
      }
      if (args.account)
        params.set('accountId', resolve(await accountsOf(call, true), args.account, 'account').id)
      const page = await json<{
        rows: {
          id: string
          occurredOn: string
          amountCents: number
          fromAccountName: string
          toAccountName: string
          note: string | null
        }[]
        total: number
      }>(await call(`/transfers?${params}`))
      return {
        total: page.total,
        hasMore: args.offset + page.rows.length < page.total,
        rows: page.rows.map((t) => ({
          id: t.id,
          date: t.occurredOn,
          amount: euros(t.amountCents),
          from: t.fromAccountName,
          to: t.toAccountName,
          note: t.note,
        })),
      }
    },
  }),

  tool({
    name: 'update_transfer',
    title: 'Edit a transfer',
    description: 'Changes fields of one transfer by id. Only the fields given change. Empty note clears it.',
    input: z.object({
      id: z.string().min(1),
      amount: amount.optional(),
      date: isoDate.optional(),
      from: z.string().optional(),
      to: z.string().optional(),
      note: z.string().max(280).optional(),
    }),
    readOnly: false,
    run: async (args, call) => {
      const patch: Record<string, unknown> = {}
      if (args.amount !== undefined) patch.amountCents = toCents(args.amount)
      if (args.date) patch.occurredOn = args.date
      if (args.from || args.to) {
        const accounts = await accountsOf(call, true)
        if (args.from) patch.fromAccountId = resolve(accounts, args.from, 'account').id
        if (args.to) patch.toAccountId = resolve(accounts, args.to, 'account').id
      }
      if (args.note !== undefined) patch.note = args.note.trim() || null
      const row = await json<{
        id: string
        occurredOn: string
        amountCents: number
        fromAccountName: string
        toAccountName: string
        note: string | null
      }>(await call(`/transfers/${encodeURIComponent(args.id)}`, { method: 'PATCH', body: patch }))
      return {
        id: row.id,
        date: row.occurredOn,
        amount: euros(row.amountCents),
        from: row.fromAccountName,
        to: row.toAccountName,
        note: row.note,
      }
    },
  }),

  tool({
    name: 'delete_transfer',
    title: 'Delete a transfer',
    description: 'Permanently deletes one transfer by id (from search_transfers or add_transfer).',
    input: z.object({ id: z.string().min(1) }),
    readOnly: false,
    destructive: true,
    run: async ({ id }, call) => {
      await ok200(await call(`/transfers/${encodeURIComponent(id)}`, { method: 'DELETE' }))
      return { deleted: id }
    },
  }),

  /* --------------------------------------------------------- accounts --- */

  tool({
    name: 'create_account',
    title: 'Create an account',
    description: 'Adds an account. The opening balance is what it held before any entry recorded here.',
    input: z.object({
      name: z.string().min(1).max(60),
      icon: iconName.default('wallet'),
      openingBalance: z.number().default(0).describe('Euros; may be negative'),
    }),
    readOnly: false,
    run: async (args, call) => {
      const row = await json<{ id: string; name: string; balanceCents: number }>(
        await call('/accounts', {
          method: 'POST',
          body: { name: args.name, icon: args.icon, initialBalanceCents: toCents(args.openingBalance) },
        }),
      )
      return { name: row.name, balance: euros(row.balanceCents) }
    },
  }),

  tool({
    name: 'update_account',
    title: 'Edit an account',
    description:
      'Renames an account, changes its icon, or sets its opening balance. To make the current balance a given ' +
      'figure, pass balance instead: the opening balance is adjusted by the difference.',
    input: z.object({
      account: z.string().describe('Current name'),
      name: z.string().min(1).max(60).optional(),
      icon: iconName.optional(),
      openingBalance: z.number().optional().describe('Euros'),
      balance: z.number().optional().describe('Euros the account should hold today'),
    }),
    readOnly: false,
    run: async (args, call) => {
      if (args.openingBalance !== undefined && args.balance !== undefined) {
        throw new ToolError('Pass openingBalance or balance, not both')
      }
      const account = resolve(await accountsOf(call, true), args.account, 'account')
      const patch: Record<string, unknown> = {}
      if (args.name) patch.name = args.name
      if (args.icon) patch.icon = args.icon
      if (args.openingBalance !== undefined) patch.initialBalanceCents = toCents(args.openingBalance)
      if (args.balance !== undefined) {
        patch.initialBalanceCents = account.initialBalanceCents + toCents(args.balance) - account.balanceCents
      }
      const row = await json<{ name: string; balanceCents: number; initialBalanceCents: number }>(
        await call(`/accounts/${encodeURIComponent(account.id)}`, { method: 'PATCH', body: patch }),
      )
      return {
        name: row.name,
        balance: euros(row.balanceCents),
        openingBalance: euros(row.initialBalanceCents),
      }
    },
  }),

  tool({
    name: 'archive_account',
    title: 'Archive an account',
    description:
      'Hides an account from new entries. Its past entries and transfers stay in history; recurring series ' +
      'on it are paused, and it stops being the investment cash account if it was one.',
    input: z.object({ account: z.string() }),
    readOnly: false,
    destructive: true,
    run: async (args, call) => {
      const account = resolve(await accountsOf(call), args.account, 'account')
      await ok200(await call(`/accounts/${encodeURIComponent(account.id)}`, { method: 'DELETE' }))
      return { archived: account.name }
    },
  }),

  tool({
    name: 'restore_account',
    title: 'Restore an archived account',
    description: 'Brings an archived account back. Paused recurring series stay paused.',
    input: z.object({ account: z.string() }),
    readOnly: false,
    run: async (args, call) => {
      const archived = (await accountsOf(call, true)).filter((a) => a.deletedAt)
      const account = resolve(archived, args.account, 'archived account')
      await ok200(await call(`/accounts/${encodeURIComponent(account.id)}/restore`, { method: 'POST' }))
      return { restored: account.name }
    },
  }),

  /* ------------------------------------------------------- categories --- */

  tool({
    name: 'create_category',
    title: 'Create a category',
    description: 'Adds an expense or income category.',
    input: z.object({
      kind: z.enum(['expense', 'income']),
      name: z.string().min(1).max(60),
      icon: iconName.default('tag'),
    }),
    readOnly: false,
    run: async (args, call) => {
      const row = await json<{ name: string; kind: string }>(
        await call('/categories', {
          method: 'POST',
          body: { kind: args.kind, name: args.name, icon: args.icon },
        }),
      )
      return { name: row.name, kind: row.kind }
    },
  }),

  tool({
    name: 'update_category',
    title: 'Edit a category',
    description: 'Renames a category or changes its icon. Its kind cannot change.',
    input: z.object({
      category: z.string().describe('Current name'),
      kind: z.enum(['expense', 'income']).optional().describe('Only to tell apart same-named categories'),
      name: z.string().min(1).max(60).optional(),
      icon: iconName.optional(),
    }),
    readOnly: false,
    run: async (args, call) => {
      const category = resolve(await categoriesOf(call, args.kind, true), args.category, 'category')
      const patch: Record<string, unknown> = {}
      if (args.name) patch.name = args.name
      if (args.icon) patch.icon = args.icon
      const row = await json<{ name: string; kind: string; icon: string }>(
        await call(`/categories/${encodeURIComponent(category.id)}`, { method: 'PATCH', body: patch }),
      )
      return { name: row.name, kind: row.kind, icon: row.icon }
    },
  }),

  tool({
    name: 'archive_category',
    title: 'Archive a category',
    description: 'Hides a category from new entries. Entries already filed under it keep it.',
    input: z.object({ category: z.string(), kind: z.enum(['expense', 'income']).optional() }),
    readOnly: false,
    destructive: true,
    run: async (args, call) => {
      const category = resolve(await categoriesOf(call, args.kind), args.category, 'category')
      await ok200(await call(`/categories/${encodeURIComponent(category.id)}`, { method: 'DELETE' }))
      return { archived: category.name }
    },
  }),

  tool({
    name: 'restore_category',
    title: 'Restore an archived category',
    description: 'Brings an archived category back.',
    input: z.object({ category: z.string(), kind: z.enum(['expense', 'income']).optional() }),
    readOnly: false,
    run: async (args, call) => {
      const archived = (await categoriesOf(call, args.kind, true)).filter((c) => c.deletedAt)
      const category = resolve(archived, args.category, 'archived category')
      await ok200(await call(`/categories/${encodeURIComponent(category.id)}/restore`, { method: 'POST' }))
      return { restored: category.name }
    },
  }),

  /* ---------------------------------------------------------- budgets --- */

  tool({
    name: 'set_budget',
    title: 'Set a monthly budget',
    description: "Sets an expense category's monthly limit. It resets each month with no rollover.",
    input: z.object({ category: z.string().describe('Expense category name'), amount }),
    readOnly: false,
    run: async (args, call) => {
      const category = resolve(await categoriesOf(call, 'expense'), args.category, 'expense category')
      await ok200(
        await call('/budgets', {
          method: 'PUT',
          body: { categoryId: category.id, amountCents: toCents(args.amount) },
        }),
      )
      return { category: category.name, monthlyBudget: args.amount }
    },
  }),

  tool({
    name: 'remove_budget',
    title: 'Remove a budget',
    description: "Removes an expense category's monthly limit.",
    input: z.object({ category: z.string() }),
    readOnly: false,
    destructive: true,
    run: async (args, call) => {
      const category = resolve(await categoriesOf(call, 'expense', true), args.category, 'expense category')
      await ok200(await call(`/budgets/${encodeURIComponent(category.id)}`, { method: 'DELETE' }))
      return { removed: category.name }
    },
  }),

  /* -------------------------------------------------------- recurring --- */

  tool({
    name: 'list_recurring',
    title: 'List recurring series',
    description: 'Recurring income and expenses (subscriptions, salary, rent) with their next posting date.',
    input: z.object({}),
    readOnly: true,
    run: async (_args, call) =>
      (
        await json<
          {
            id: string
            kind: string
            amountCents: number
            name: string | null
            accountName: string
            categoryName: string | null
            frequency: string
            intervalCount: number
            startDate: string
            endDate: string | null
            nextRunOn: string
            isActive: number
          }[]
        >(await call('/recurring'))
      ).map((r) => ({
        id: r.id,
        kind: r.kind,
        amount: euros(r.amountCents),
        name: r.name,
        account: r.accountName,
        category: r.categoryName,
        every: r.intervalCount === 1 ? r.frequency : `${r.intervalCount} × ${r.frequency}`,
        startDate: r.startDate,
        endDate: r.endDate,
        nextOn: r.nextRunOn,
        active: r.isActive === 1,
      })),
  }),

  tool({
    name: 'create_recurring',
    title: 'Create a recurring series',
    description:
      'Adds an income or expense that posts itself on a schedule, e.g. monthly rent from startDate. ' +
      'Occurrences that already fell due are posted on the next scheduled run.',
    input: z.object({
      kind: z.enum(['expense', 'income']),
      amount,
      account: z.string(),
      category: z.string().optional(),
      name: z.string().max(80).optional(),
      frequency: z.enum(FREQUENCIES),
      every: z.number().int().min(1).max(365).default(1).describe('2 with weekly means every two weeks'),
      startDate: isoDate,
      endDate: isoDate.optional(),
    }),
    readOnly: false,
    run: async (args, call) => {
      const account = resolve(await accountsOf(call), args.account, 'account')
      const category = args.category
        ? resolve(await categoriesOf(call, args.kind), args.category, `${args.kind} category`)
        : null
      const row = await json<{ id: string; nextRunOn: string }>(
        await call('/recurring', {
          method: 'POST',
          body: {
            kind: args.kind,
            amountCents: toCents(args.amount),
            accountId: account.id,
            categoryId: category?.id ?? null,
            name: args.name ?? null,
            frequency: args.frequency,
            intervalCount: args.every,
            startDate: args.startDate,
            endDate: args.endDate ?? null,
          },
        }),
      )
      return { id: row.id, nextOn: row.nextRunOn }
    },
  }),

  tool({
    name: 'update_recurring',
    title: 'Edit a recurring series',
    description:
      'Changes a recurring series by id. Affects future postings only; entries already posted stay as they ' +
      'are. Set active to false to pause it. Empty category or name clears it.',
    input: z.object({
      id: z.string().min(1),
      amount: amount.optional(),
      account: z.string().optional(),
      category: z.string().optional(),
      name: z.string().max(80).optional(),
      frequency: z.enum(FREQUENCIES).optional(),
      every: z.number().int().min(1).max(365).optional(),
      startDate: isoDate.optional(),
      endDate: isoDate.nullable().optional().describe('null removes the end date'),
      active: z.boolean().optional(),
    }),
    readOnly: false,
    run: async (args, call) => {
      const rules = await json<{ id: string; kind: 'expense' | 'income' }[]>(await call('/recurring'))
      const rule = rules.find((r) => r.id === args.id)
      if (!rule) throw new ToolError(`No recurring series with id ${args.id}`)
      const patch: Record<string, unknown> = {}
      if (args.amount !== undefined) patch.amountCents = toCents(args.amount)
      if (args.account) patch.accountId = resolve(await accountsOf(call), args.account, 'account').id
      if (args.category !== undefined) {
        patch.categoryId = args.category
          ? resolve(await categoriesOf(call, rule.kind), args.category, `${rule.kind} category`).id
          : null
      }
      if (args.name !== undefined) patch.name = args.name.trim() || null
      if (args.frequency) patch.frequency = args.frequency
      if (args.every !== undefined) patch.intervalCount = args.every
      if (args.startDate) patch.startDate = args.startDate
      if (args.endDate !== undefined) patch.endDate = args.endDate
      if (args.active !== undefined) patch.isActive = args.active
      const row = await json<{ id: string; nextRunOn: string; isActive: number }>(
        await call(`/recurring/${encodeURIComponent(args.id)}`, { method: 'PATCH', body: patch }),
      )
      return { id: row.id, nextOn: row.nextRunOn, active: row.isActive === 1 }
    },
  }),

  tool({
    name: 'delete_recurring',
    title: 'Delete a recurring series',
    description: 'Stops a recurring series for good. Entries it already posted stay in history.',
    input: z.object({ id: z.string().min(1) }),
    readOnly: false,
    destructive: true,
    run: async ({ id }, call) => {
      await ok200(await call(`/recurring/${encodeURIComponent(id)}`, { method: 'DELETE' }))
      return { deleted: id }
    },
  }),

  /* ------------------------------------------------------ investments --- */

  tool({
    name: 'list_funds',
    title: 'List funds',
    description: 'Every fund the portfolio has held, with ISIN, short name and target allocation.',
    input: z.object({}),
    readOnly: true,
    run: async (_args, call) =>
      (await fundsOf(call)).map((f) => ({
        isin: f.isin,
        name: f.name,
        shortName: f.shortName,
        targetPercent: f.targetBps / 100,
      })),
  }),

  tool({
    name: 'list_investment_orders',
    title: 'List investment orders',
    description: 'Fund orders, newest first, optionally for one fund.',
    input: z.object({
      fund: z.string().optional().describe('ISIN, name or short name'),
      limit: z.number().int().min(1).max(500).default(50),
    }),
    readOnly: true,
    run: async (args, call) => {
      const isin = args.fund ? resolveFund(await fundsOf(call), args.fund).isin : null
      const rows = await json<
        {
          brokerOperationId: string
          isin: string
          fundName: string
          fundShortName: string | null
          kind: string
          tradedOn: string
          settledOn: string
          shareUnits: number
          navMicros: number
          amountCents: number
        }[]
      >(await call('/investments/orders'))
      return rows
        .filter((o) => !isin || o.isin === isin)
        .slice(0, args.limit)
        .map((o) => ({
          operationId: o.brokerOperationId,
          fund: o.fundShortName ?? o.fundName,
          isin: o.isin,
          kind: o.kind,
          tradedOn: o.tradedOn,
          settledOn: o.settledOn,
          shares: o.shareUnits / 1e8,
          price: o.navMicros / 1e6,
          amount: euros(o.amountCents),
        }))
    },
  }),

  tool({
    name: 'add_investment_orders',
    title: 'Add investment orders',
    description:
      "Records executed fund orders, as the broker's .xls import does. operationId is the broker's own " +
      'reference; an order whose operationId is already stored is skipped, so repeating a call is safe. ' +
      'kind: buy and sell move cash; transferIn and transferOut are fund switches (traspasos) and move none. ' +
      'While an account is linked as the investment cash account, a buy takes its amount from that account and ' +
      'a sell pays it back. Give shares and price as exact decimals, as the broker prints them.',
    input: z.object({
      orders: z
        .array(
          z.object({
            operationId: z.string().min(1).max(60),
            isin: z.string().regex(/^[A-Z0-9]{12}$/, 'Expected a 12-character ISIN'),
            fundName: z.string().min(1).max(120).describe("The fund's full name, used if the fund is new"),
            kind: z.enum(ORDER_KINDS),
            tradedOn: isoDate,
            settledOn: isoDate.optional().describe('Defaults to tradedOn'),
            shares: decimal.describe('Number of shares, up to 8 decimals'),
            price: decimal.describe('NAV per share in euros, up to 6 decimals'),
            amount: decimal.describe('Order amount in euros'),
          }),
        )
        .min(1)
        .max(200),
    }),
    readOnly: false,
    run: async (args, call) => {
      const orders = args.orders.map((o) => ({
        brokerOperationId: o.operationId,
        isin: o.isin,
        fundName: o.fundName,
        kind: o.kind,
        tradedOn: o.tradedOn,
        settledOn: o.settledOn ?? o.tradedOn,
        shareUnits: parseScaledDecimal(String(o.shares), 8),
        navMicros: parseScaledDecimal(String(o.price), 6),
        amountCents: parseScaledDecimal(String(o.amount), 2),
      }))
      return json<{ inserted: number; skipped: number; newFunds: number }>(
        await call('/investments/orders/import', { method: 'POST', body: { orders } }),
      )
    },
  }),

  tool({
    name: 'set_investment_targets',
    title: 'Set target allocation',
    description:
      'Sets the target share of the portfolio for one or more funds, in percent. Funds not listed keep their ' +
      'target. All targets together cannot exceed 100. 0 means no target.',
    input: z.object({
      targets: z
        .array(
          z.object({
            fund: z.string().describe('ISIN, name or short name'),
            percent: z.number().min(0).max(100),
          }),
        )
        .min(1),
    }),
    readOnly: false,
    run: async (args, call) => {
      const funds = await fundsOf(call)
      const next = new Map(funds.map((f) => [f.isin, f.targetBps]))
      for (const t of args.targets) next.set(resolveFund(funds, t.fund).isin, Math.round(t.percent * 100))
      const total = [...next.values()].reduce((sum, bps) => sum + bps, 0)
      if (total > 10000) throw new ToolError(`Targets would add up to ${total / 100}%, over 100%`)
      await ok200(
        await call('/investments/targets', {
          method: 'PUT',
          body: { targets: [...next].map(([isin, targetBps]) => ({ isin, targetBps })) },
        }),
      )
      return funds.map((f) => ({ fund: f.shortName ?? f.name, targetPercent: next.get(f.isin)! / 100 }))
    },
  }),

  tool({
    name: 'rename_fund',
    title: 'Set a fund short name',
    description: 'Sets the short name a fund is shown by. Empty string clears it.',
    input: z.object({ fund: z.string().describe('ISIN, name or short name'), shortName: z.string().max(40) }),
    readOnly: false,
    run: async (args, call) => {
      const fund = resolveFund(await fundsOf(call), args.fund)
      await ok200(
        await call(`/investments/funds/${encodeURIComponent(fund.isin)}`, {
          method: 'PATCH',
          body: { shortName: args.shortName.trim() || null },
        }),
      )
      return { isin: fund.isin, shortName: args.shortName.trim() || null }
    },
  }),

  tool({
    name: 'set_investment_cash_account',
    title: 'Link the investment cash account',
    description:
      'Chooses the one account that holds the portfolio cash: buys come out of it, sells go back in, and net ' +
      'worth adds the funds on top. Pass null to unlink. Net worth history is rebuilt straight away.',
    input: z.object({ account: z.string().nullable() }),
    readOnly: false,
    run: async (args, call) => {
      const account = args.account ? resolve(await accountsOf(call), args.account, 'account') : null
      await ok200(
        await call('/investments/account', { method: 'PUT', body: { accountId: account?.id ?? null } }),
      )
      return { linkedAccount: account?.name ?? null }
    },
  }),

  tool({
    name: 'refresh_fund_prices',
    title: 'Refresh fund prices',
    description: 'Fetches the latest fund prices now instead of waiting for the scheduled sync.',
    input: z.object({}),
    readOnly: false,
    run: async (_args, call) =>
      json<{ updated: number }>(await call('/investments/prices/refresh', { method: 'POST' })),
  }),

  /* -------------------------------------------------------- analytics --- */

  tool({
    name: 'monthly_totals',
    title: 'Monthly income and expenses',
    description: 'Income, expenses and balance per month, ending at endMonth (default this month).',
    input: z.object({
      months: z.union([z.number().int().min(1).max(240), z.literal('all')]).default(12),
      endMonth: month.optional(),
    }),
    readOnly: true,
    run: async (args, call) => {
      const end = args.endMonth ?? today().slice(0, 7)
      const rows = await json<
        { month: string; incomeCents: number; expenseCents: number; balanceCents: number }[]
      >(await call(`/analytics/monthly?month=${end}&months=${args.months}`))
      return rows.map((r) => ({
        month: r.month,
        income: euros(r.incomeCents),
        expenses: euros(r.expenseCents),
        balance: euros(r.balanceCents),
      }))
    },
  }),

  tool({
    name: 'category_totals',
    title: 'Totals by category',
    description: "A month's expenses or income per category. Defaults to this month's expenses.",
    input: z.object({ month: month.optional(), kind: z.enum(['expense', 'income']).default('expense') }),
    readOnly: true,
    run: async (args, call) => {
      const m = args.month ?? today().slice(0, 7)
      const rows = await json<{ categoryName: string; totalCents: number }[]>(
        await call(`/analytics/by-category?month=${m}&kind=${args.kind}`),
      )
      return rows.map((r) => ({ category: r.categoryName, amount: euros(r.totalCents) }))
    },
  }),

  tool({
    name: 'net_worth_history',
    title: 'Net worth history',
    description: 'Net worth at the end of each month (today for the current month), oldest first.',
    input: z.object({ fromMonth: month.optional() }),
    readOnly: true,
    run: async (args, call) => {
      const rows = await json<{ capturedOn: string; amountCents: number }[]>(
        await call('/analytics/net-worth'),
      )
      return rows
        .filter((r) => !args.fromMonth || r.capturedOn.slice(0, 7) >= args.fromMonth)
        .map((r) => ({ month: r.capturedOn.slice(0, 7), netWorth: euros(r.amountCents) }))
    },
  }),

  /* ----------------------------------------------------------- ledger --- */

  tool({
    name: 'account_statement',
    title: 'Account statement',
    description:
      'Every movement on one account, oldest first, with the balance after each: income, expenses, transfers ' +
      'in and out, and fund buys and sells while the account holds the investment cash. Gives the opening ' +
      'balance before the period, the closing balance at its end, and what went in and out. Use it to explain ' +
      'or reconcile a balance. Pick a month, or from/to (either may be left open); none means all history.',
    input: z.object({
      account: z.string(),
      month: month.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
    }),
    readOnly: true,
    run: async (args, call) => {
      const account = resolve(await accountsOf(call, true), args.account, 'account')
      const params = new URLSearchParams()
      for (const key of ['month', 'from', 'to'] as const) if (args[key]) params.set(key, args[key])
      const statement = await json<{
        accountName: string
        from: string | null
        to: string | null
        openingBalanceCents: number
        closingBalanceCents: number
        inCents: number
        outCents: number
        truncated: boolean
        movements: {
          id: string
          date: string
          type: string
          amountCents: number
          balanceAfterCents: number
          name: string | null
          category: string | null
          counterparty: string | null
        }[]
      }>(await call(`/accounts/${encodeURIComponent(account.id)}/statement?${params}`))
      return {
        account: statement.accountName,
        from: statement.from,
        to: statement.to,
        openingBalance: euros(statement.openingBalanceCents),
        totalIn: euros(statement.inCents),
        totalOut: euros(statement.outCents),
        closingBalance: euros(statement.closingBalanceCents),
        movementCount: statement.movements.length,
        ...(statement.truncated
          ? { truncated: 'Only the first 2000 movements; narrow the dates for the rest' }
          : {}),
        movements: statement.movements.map((m) => ({
          id: m.id,
          date: m.date,
          type: m.type,
          amount: euros(m.amountCents),
          balanceAfter: euros(m.balanceAfterCents),
          ...(m.name ? { name: m.name } : {}),
          ...(m.category ? { category: m.category } : {}),
          ...(m.counterparty ? { counterparty: m.counterparty } : {}),
        })),
      }
    },
  }),

  tool({
    name: 'balances_on',
    title: 'Balances on a date',
    description:
      'What every account held at the end of a given day, and their sum. Archived accounts are included ' +
      'and marked. The sum excludes fund value; net_worth_history has month-end net worth with it.',
    input: z.object({ date: isoDate }),
    readOnly: true,
    run: async ({ date }, call) => {
      const rows = await json<
        { name: string; archived: boolean; holdsInvestmentCash: boolean; balanceCents: number }[]
      >(await call(`/analytics/balances?date=${date}`))
      return {
        date,
        total: euros(rows.reduce((sum, r) => sum + r.balanceCents, 0)),
        accounts: rows.map((r) => ({
          name: r.name,
          balance: euros(r.balanceCents),
          ...(r.archived ? { archived: true } : {}),
          ...(r.holdsInvestmentCash ? { holdsInvestmentCash: true } : {}),
        })),
      }
    },
  }),

  tool({
    name: 'totals',
    title: 'Totals',
    description:
      'Sums income and expenses over any filter: a month or from/to, kind, account, category, or text in the ' +
      'name. Optionally broken down by category, name (the shop or source), account or month. Transfers are ' +
      'never income or expense, so they are not counted. Prefer this to adding up search results.',
    input: z.object({
      month: month.optional(),
      from: isoDate.optional(),
      to: isoDate.optional(),
      kind: z.enum(['expense', 'income']).optional(),
      account: z.string().optional(),
      category: z.string().optional(),
      search: z.string().max(120).optional(),
      groupBy: z.enum(['none', 'category', 'name', 'account', 'month']).default('none'),
    }),
    readOnly: true,
    run: async (args, call) => {
      const params = new URLSearchParams({ groupBy: args.groupBy })
      for (const key of ['month', 'from', 'to', 'kind', 'search'] as const)
        if (args[key]) params.set(key, args[key])
      if (args.account)
        params.set('accountId', resolve(await accountsOf(call, true), args.account, 'account').id)
      if (args.category) {
        params.set(
          'categoryId',
          resolve(await categoriesOf(call, args.kind, true), args.category, 'category').id,
        )
      }
      const totals = await json<{
        incomeCents: number
        expenseCents: number
        netCents: number
        count: number
        groups?: {
          key: string | null
          incomeCents: number
          expenseCents: number
          netCents: number
          count: number
        }[]
      }>(await call(`/analytics/totals?${params}`))
      return {
        income: euros(totals.incomeCents),
        expenses: euros(totals.expenseCents),
        net: euros(totals.netCents),
        count: totals.count,
        ...(totals.groups
          ? {
              groups: totals.groups.map((g) => ({
                [args.groupBy]: g.key,
                income: euros(g.incomeCents),
                expenses: euros(g.expenseCents),
                net: euros(g.netCents),
                count: g.count,
              })),
            }
          : {}),
      }
    },
  }),
]

const TOOL_LIST = TOOLS.map((t) => {
  const { $schema: _ignored, ...inputSchema } = z.toJSONSchema(t.input) as Record<string, unknown>
  return {
    name: t.name,
    title: t.title,
    description: t.description,
    inputSchema,
    annotations: {
      title: t.title,
      readOnlyHint: t.readOnly,
      destructiveHint: t.destructive ?? false,
      openWorldHint: false,
    },
  }
})

/** What the app's Integrations screen shows, read from the same list agents get. */
export const MCP_TOOL_SUMMARIES: McpToolSummary[] = TOOLS.map((t) => ({
  name: t.name,
  title: t.title,
  access: t.readOnly ? 'read' : t.destructive ? 'delete' : 'write',
}))

interface RpcRequest {
  jsonrpc: '2.0'
  id?: string | number | null
  method: string
  params?: Record<string, unknown>
}

const ok = (id: RpcRequest['id'], result: unknown) => ({ jsonrpc: '2.0', id, result })
const fail = (id: RpcRequest['id'], code: number, message: string) => ({
  jsonrpc: '2.0',
  id: id ?? null,
  error: { code, message },
})

async function callTool(params: Record<string, unknown> | undefined, call: CallApi) {
  const found = TOOLS.find((t) => t.name === params?.name)
  if (!found) return null
  const parsed = found.input.safeParse(params?.arguments ?? {})
  if (!parsed.success) {
    const message = parsed.error.issues.map((i) => `${i.path.join('.') || 'input'}: ${i.message}`).join('; ')
    return { content: [{ type: 'text', text: message }], isError: true }
  }
  try {
    // The tool's own schema has just checked the input; the cast only
    // restores the per-tool argument type the array widened away.
    const result = await (found.run as (args: unknown, call: CallApi) => Promise<unknown>)(parsed.data, call)
    return {
      content: [{ type: 'text', text: JSON.stringify(result, null, 2) }],
      structuredContent: Array.isArray(result) ? { items: result } : result,
    }
  } catch (error) {
    if (error instanceof ToolError) return { content: [{ type: 'text', text: error.message }], isError: true }
    throw error
  }
}

async function dispatch(message: RpcRequest, call: CallApi) {
  const { id, method, params } = message
  switch (method) {
    case 'initialize': {
      const requested = String(params?.protocolVersion ?? '')
      return ok(id, {
        protocolVersion: PROTOCOL_VERSIONS.includes(requested) ? requested : PROTOCOL_VERSIONS[0],
        capabilities: { tools: { listChanged: false } },
        serverInfo: SERVER_INFO,
        instructions: INSTRUCTIONS,
      })
    }
    case 'ping':
      return ok(id, {})
    case 'tools/list':
      return ok(id, { tools: TOOL_LIST })
    case 'tools/call': {
      const result = await callTool(params, call)
      return result ? ok(id, result) : fail(id, -32602, `Unknown tool: ${String(params?.name)}`)
    }
    default:
      return fail(id, -32601, `Method not found: ${method}`)
  }
}

export async function handleMcp(request: Request, call: CallApi): Promise<Response> {
  // No server-initiated stream is offered, which the transport allows by
  // answering GET with 405.
  if (request.method !== 'POST') {
    return new Response('Method Not Allowed', { status: 405, headers: { allow: 'POST' } })
  }

  let payload: unknown
  try {
    payload = await request.json()
  } catch {
    return Response.json(fail(null, -32700, 'Parse error'), { status: 400 })
  }

  const messages = (Array.isArray(payload) ? payload : [payload]) as RpcRequest[]
  const responses = []
  for (const message of messages) {
    if (!message || message.jsonrpc !== '2.0' || typeof message.method !== 'string') {
      responses.push(fail(message?.id, -32600, 'Invalid request'))
      continue
    }
    // Notifications (no id) get no answer.
    if (message.id === undefined) continue
    try {
      responses.push(await dispatch(message, call))
    } catch (error) {
      console.error(error)
      responses.push(fail(message.id, -32603, 'Internal error'))
    }
  }

  if (responses.length === 0) return new Response(null, { status: 202 })
  return Response.json(Array.isArray(payload) ? responses : responses[0])
}
