import { Hono } from 'hono'
import { cors } from 'hono/cors'
import { createMiddleware } from 'hono/factory'
import { createApi } from './api.ts'
import { runJobs } from './jobs.ts'
import { handleMcp, MCP_TOOL_SUMMARIES } from './mcp.ts'
import type { McpStatus } from '../shared/types.ts'

/** API_TOKEN is a Worker secret (`wrangler secret put API_TOKEN`), so it is
 *  not in the generated wrangler.toml types. */
type Bindings = Env & { API_TOKEN?: string }

const app = new Hono<{ Bindings: Bindings }>()

/*
 * The frontend lives on Pages, a different origin from this Worker, so
 * cross-origin calls need CORS rather than the same-origin relative fetch a
 * single Node process used to get for free. `_redirects`-based proxying
 * (rewriting /api/* to an external origin) turned out not to be something
 * Cloudflare Pages actually supports — see public/_redirects — so this is
 * the real mechanism, not a fallback.
 *
 * Matches the Pages domain configured as PAGES_ORIGIN (wrangler.toml) plus
 * its per-deploy preview subdomains (<hash>.<project>.pages.dev), and
 * localhost for anyone hitting the deployed API directly from a local build.
 * Reading it from an env var rather than a hardcoded domain is what lets
 * this same code work for anyone deploying their own copy — see the
 * "Deploy to your own Cloudflare account" section in the README.
 */
const LOCALHOST_ORIGIN = /^http:\/\/localhost:\d+$/

function isAllowedOrigin(origin: string, pagesOrigin: string): boolean {
  if (LOCALHOST_ORIGIN.test(origin)) return true
  try {
    const requested = new URL(origin)
    const configuredHost = new URL(pagesOrigin).host
    return (
      requested.protocol === 'https:' &&
      (requested.host === configuredHost || requested.host.endsWith(`.${configuredHost}`))
    )
  } catch {
    return false
  }
}

function isLocalRequest(url: string): boolean {
  const { hostname } = new URL(url)
  return hostname === 'localhost' || hostname === '127.0.0.1'
}

/** Compares digests in constant time, so response timing reveals nothing about the key. */
async function sameSecret(given: string, expected: string): Promise<boolean> {
  const encoder = new TextEncoder()
  const [a, b] = await Promise.all(
    [given, expected].map((value) => crypto.subtle.digest('SHA-256', encoder.encode(value))),
  )
  return crypto.subtle.timingSafeEqual(a!, b!)
}

app.use(
  '/api/*',
  cors({
    origin: (origin, c) => (origin && isAllowedOrigin(origin, c.env.PAGES_ORIGIN) ? origin : null),
  }),
)

/*
 * Every API call carries `Authorization: Bearer <API_TOKEN>`. A Worker with no
 * token set refuses everything rather than serving open, except under
 * `wrangler dev` on localhost, where there is nothing to protect.
 *
 * A key rather than Cloudflare Access: Pages and this Worker are different
 * sites, and Safari (the installed iPhone app included) blocks the Access
 * cookie on cross-site requests.
 */
const requireKey = createMiddleware<{ Bindings: Bindings }>(async (c, next) => {
  if (c.req.method === 'OPTIONS' || c.req.path === '/api/health') return next()
  const expected = c.env.API_TOKEN
  if (!expected) {
    if (isLocalRequest(c.req.url)) return next()
    return c.json({ error: 'This server has no API_TOKEN set, so it refuses every request' }, 503)
  }
  const given = c.req.header('authorization')?.replace(/^Bearer\s+/i, '') ?? ''
  if (!(await sameSecret(given, expected))) return c.json({ error: 'Missing or wrong access key' }, 401)
  return next()
})

app.use('/api/*', requireKey)

const api = createApi()

/*
 * MCP for Claude and other agents, behind the same key. Tools call the API
 * above in-process, so they inherit its validation. A browser page has no
 * business here: refusing any foreign Origin keeps a website from driving a
 * keyless local server through the visitor's browser (DNS rebinding).
 */
app.all('/mcp', requireKey, (c) => {
  const origin = c.req.header('origin')
  if (origin && !isAllowedOrigin(origin, c.env.PAGES_ORIGIN)) {
    return c.json({ error: 'Origin not allowed' }, 403)
  }
  return handleMcp(c.req.raw, async (path, init) =>
    api.request(
      path,
      {
        method: init?.method ?? 'GET',
        headers: init?.body === undefined ? undefined : { 'content-type': 'application/json' },
        body: init?.body === undefined ? undefined : JSON.stringify(init.body),
      },
      c.env,
      c.executionCtx,
    ),
  )
})

app.get('/api/mcp', (c) =>
  c.json<McpStatus>({ requiresKey: Boolean(c.env.API_TOKEN), tools: MCP_TOOL_SUMMARIES }),
)

app.route('/api', api)
app.get('/', (c) => c.text('Ledgr API — the frontend is served from Pages, not here.'))

export default {
  fetch: app.fetch,

  /*
   * The Node process used to catch up recurring postings on boot and every
   * 30 minutes via setInterval, because a laptop is often asleep at the
   * moment something falls due. A Worker has no persistent process to run
   * that on — the Cron Trigger in wrangler.toml calls this on the same
   * schedule instead, and runJobs stays just as idempotent either way.
   */
  async scheduled(_event, env, ctx) {
    ctx.waitUntil(
      runJobs(env.DB).then((report) => {
        if (report.postedTransactions > 0) {
          console.log(`[jobs] posted ${report.postedTransactions} recurring transaction(s)`)
        }
      }),
    )
  },
} satisfies ExportedHandler<Bindings>
