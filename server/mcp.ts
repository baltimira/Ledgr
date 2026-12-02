import { z } from 'zod'
import { today } from './db.ts'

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
  'expenses: use add_transfer for them.'

class ToolError extends Error {}

const euros = (cents: number) => Math.round(cents) / 100
const toCents = (amount: number) => Math.round(amount * 100)

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Expected YYYY-MM-DD')
const month = z.string().regex(/^\d{4}-\d{2}$/, 'Expected YYYY-MM')
const amount = z.number().positive().describe('Amount in euros, always positive, e.g. 12.4')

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

const accountsOf = async (call: CallApi) => json<AccountRow[]>(await call('/accounts'))
const categoriesOf = async (call: CallApi, kind?: string) =>
  json<CategoryRow[]>(await call(`/categories${kind ? `?kind=${kind}` : ''}`))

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
    description: 'Live accounts with their current balance in euros.',
    input: z.object({}),
    readOnly: true,
    run: async (_args, call) =>
      (await accountsOf(call)).map((a) => ({
        name: a.name,
        balance: euros(a.balanceCents),
        holdsInvestmentCash: a.isInvestmentAccount === 1,
      })),
  }),

  tool({
    name: 'list_categories',
    title: 'List categories',
    description: 'Live categories. Expense and income categories are separate lists.',
    input: z.object({ kind: z.enum(['expense', 'income']).optional() }),
    readOnly: true,
    run: async ({ kind }, call) =>
      (await categoriesOf(call, kind)).map((c) => ({ name: c.name, kind: c.kind })),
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
    }),
    readOnly: true,
    run: async (args, call) => {
      const params = new URLSearchParams({ limit: String(args.limit) })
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
        total?: number
      }>(await call(`/transactions?${params}`))
      return {
        total: page.total,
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
    description: 'Permanently deletes one expense or income by id (from search_transactions or add_transaction).',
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
        expensesByCategory: byCategory.map((c) => ({ category: c.categoryName, amount: euros(c.totalCents) })),
      }
    },
  }),

  tool({
    name: 'budget_status',
    title: 'Budget status',
    description: 'Each budgeted expense category with its monthly limit and what has been spent. Defaults to this month.',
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
          json<{ name: string; shortName: string | null; valueCents: number; gainCents: number; weightBps: number }[]>(r),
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
