import { useEffect, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { GridMark } from '@/components/brand/GridMark'
import { DitherField } from '@/components/brand/DitherField'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { LOCKED_EVENT, setAccessKey } from '@/lib/accessKey'
import { apiUrl } from '@/lib/api'

/*
 * Covers the app whenever the API answers 401, then refetches everything once
 * a key checks out. Not a login: there are no users, just the one key the
 * Worker holds as API_TOKEN, entered once per device.
 */
export function AccessGate() {
  const queryClient = useQueryClient()
  const [locked, setLocked] = useState(false)
  const [key, setKey] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [checking, setChecking] = useState(false)

  useEffect(() => {
    const lock = () => setLocked(true)
    window.addEventListener(LOCKED_EVENT, lock)
    return () => window.removeEventListener(LOCKED_EVENT, lock)
  }, [])

  if (!locked) return null

  const unlock = async (event: React.FormEvent) => {
    event.preventDefault()
    const candidate = key.trim()
    if (!candidate) return setError('Paste the access key')
    setChecking(true)
    setError(null)
    try {
      const response = await fetch(apiUrl('/accounts'), {
        headers: { authorization: `Bearer ${candidate}` },
      })
      if (response.status === 401) return setError("That key isn't right")
      if (!response.ok) return setError('The server could not be reached. Try again in a moment.')
      setAccessKey(candidate)
      setLocked(false)
      setKey('')
      await queryClient.resetQueries()
    } catch {
      setError('The server could not be reached. Try again in a moment.')
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="fixed inset-0 isolate z-[100] grid place-items-center overflow-hidden bg-background px-5">
      <DitherField
        origin={[0.5, 1.1]}
        radius={0.9}
        intensity={0.55}
        className="absolute inset-0 -z-10 opacity-40"
      />
      <form
        onSubmit={unlock}
        className="flex w-full max-w-[360px] flex-col gap-5 rounded-2xl border border-border bg-card p-6"
      >
        <GridMark size={28} />
        <div className="flex flex-col gap-1.5">
          <h1 className="heading-tight text-[22px]">Enter your access key</h1>
          <p className="text-[13.5px] leading-relaxed text-muted-foreground">
            This server only answers requests that carry its key. You enter it once on each device.
          </p>
        </div>
        <div className="flex flex-col gap-1.5">
          <Label htmlFor="access-key">Access key</Label>
          <Input
            id="access-key"
            type="password"
            autoFocus
            autoComplete="current-password"
            value={key}
            onChange={(event) => setKey(event.target.value)}
            className="font-mono"
          />
        </div>
        {error && <p className="text-[13px] text-destructive">{error}</p>}
        <Button type="submit" disabled={checking}>
          {checking ? 'Checking…' : 'Unlock'}
        </Button>
      </form>
    </div>
  )
}
