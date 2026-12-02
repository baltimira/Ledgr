import { env } from 'cloudflare:workers'
import { describe, expect, it } from 'vitest'
import worker from '../server/index.ts'

const ctx = { waitUntil() {}, passThroughOnException() {} } as unknown as ExecutionContext

function call(url: string, token: string | undefined, headers: Record<string, string> = {}) {
  return worker.fetch(new Request(url, { headers }), { ...env, API_TOKEN: token }, ctx)
}

describe('the access key', () => {
  const remote = 'https://ledgr-api.example.workers.dev/api/accounts'

  it('refuses a request without the key', async () => {
    expect((await call(remote, 'secret')).status).toBe(401)
  })

  it('refuses a wrong key', async () => {
    expect((await call(remote, 'secret', { authorization: 'Bearer nope' })).status).toBe(401)
  })

  it('accepts the right key', async () => {
    expect((await call(remote, 'secret', { authorization: 'Bearer secret' })).status).toBe(200)
  })

  it('refuses everything when a deployed Worker has no key set', async () => {
    expect((await call(remote, undefined, { authorization: 'Bearer anything' })).status).toBe(503)
  })

  it('stays open on localhost when no key is set', async () => {
    expect((await call('http://localhost:8787/api/accounts', undefined)).status).toBe(200)
  })

  it('leaves the health check open', async () => {
    expect((await call('https://ledgr-api.example.workers.dev/api/health', 'secret')).status).toBe(200)
  })
})
