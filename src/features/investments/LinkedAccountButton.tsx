import { useEffect, useState } from 'react'
import { Link2, Plus, Unlink } from 'lucide-react'
import { toast } from 'sonner'
import { Button } from '@/components/ui/button'
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DynamicIcon } from '@/components/brand/DynamicIcon'
import { Money } from '@/components/brand/Money'
import { useAccounts } from '@/features/accounts/hooks'
import { useLinkInvestmentAccount, usePortfolioSummary } from '@/features/investments/hooks'
import { useQuickActions } from '@/features/quick-actions/QuickActions'
import { api } from '@/lib/api'
import { resolveIcon } from '@/lib/icons'

/** Names the account holding the portfolio's cash, and opens the picker that changes it. */
export function LinkedAccountButton() {
  const summary = usePortfolioSummary()
  const [open, setOpen] = useState(false)
  const linked = summary.data?.linkedAccount ?? null

  return (
    <>
      <Button variant="outline" className="gap-2" onClick={() => setOpen(true)} disabled={summary.isLoading}>
        {linked ? (
          <>
            <DynamicIcon name={linked.icon} className="size-4 text-muted-foreground" />
            <span className="max-w-[160px] truncate">{linked.name}</span>
            <Money cents={linked.balanceCents} className="text-[12.5px] text-muted-foreground" />
          </>
        ) : (
          <>
            <Link2 className="size-4 text-muted-foreground" strokeWidth={1.75} />
            Link cash account
          </>
        )}
      </Button>
      <LinkAccountDialog open={open} onClose={() => setOpen(false)} linkedId={linked?.id ?? null} />
    </>
  )
}

function LinkAccountDialog({
  open,
  onClose,
  linkedId,
}: {
  open: boolean
  onClose: () => void
  linkedId: string | null
}) {
  const accounts = useAccounts()
  const summary = usePortfolioSummary()
  const link = useLinkInvestmentAccount()
  const { openAccount } = useQuickActions()
  const [accountId, setAccountId] = useState<string>('')
  const [cash, setCash] = useState('')
  const [error, setError] = useState<string | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    if (!open) return
    setAccountId(linkedId ?? '')
    setCash('')
    setError(null)
  }, [open, linkedId])

  const options = accounts.data ?? []
  const chosen = options.find((a) => a.id === accountId)
  const previous = options.find((a) => a.id === linkedId)
  // What buys minus sells take out of the linked account. Shown before
  // linking, because otherwise the balance just drops with no explanation.
  const ordersNetCents = summary.data?.contributedCents ?? 0
  const switching = Boolean(chosen && chosen.id !== linkedId)
  const projectedCents = chosen ? (switching ? chosen.balanceCents - ordersNetCents : chosen.balanceCents) : 0

  const save = async (next: string | null) => {
    setError(null)
    let actualCents: number | null = null
    if (next && cash.trim()) {
      const value = Number(cash.replace(/\s/g, '').replace(/\./g, '').replace(',', '.'))
      if (!Number.isFinite(value)) return setError('That cash amount is not a number')
      actualCents = Math.round(value * 100)
    }

    setSaving(true)
    try {
      // The opening balance is the one figure that can absorb the difference
      // without touching any recorded transaction.
      if (next && chosen && actualCents !== null && actualCents !== projectedCents) {
        await api.accounts.update(chosen.id, {
          initialBalanceCents: chosen.initialBalanceCents + (actualCents - projectedCents),
        })
      }
      await link.mutateAsync({ accountId: next })
      toast.success(next ? `Investments linked to ${chosen?.name ?? 'account'}` : 'Investments unlinked')
      onClose()
    } catch (saveError) {
      setError(saveError instanceof Error ? saveError.message : 'Could not save the link')
    } finally {
      setSaving(false)
    }
  }

  return (
    <Dialog open={open} onOpenChange={(next) => !next && onClose()}>
      <DialogContent className="sm:max-w-[420px]">
        <DialogHeader>
          <DialogTitle>Cash account</DialogTitle>
          <DialogDescription>
            Every buy takes its amount from this account and every sell pays it back. Fund switches move no
            cash. Net worth then counts this account's cash plus the current value of your funds. Only one
            account can be linked.
          </DialogDescription>
        </DialogHeader>

        {accounts.isSuccess && options.length === 0 ? (
          <div className="flex flex-col items-start gap-3 rounded-lg border border-dashed border-border p-4">
            <p className="text-[13.5px] text-muted-foreground">
              You have no accounts yet. Add the account your broker holds your cash in, then link it here.
            </p>
            <Button
              type="button"
              variant="outline"
              className="gap-1.5"
              onClick={() => {
                onClose()
                openAccount()
              }}
            >
              <Plus className="size-4" strokeWidth={2.25} />
              Add an account
            </Button>
          </div>
        ) : (
          <>
            <div className="flex flex-col gap-1.5">
              <Label>Account</Label>
              <Select value={accountId} onValueChange={setAccountId}>
                <SelectTrigger className="w-full min-w-0 *:data-[slot=select-value]:min-w-0">
                  <SelectValue placeholder="Choose an account" />
                </SelectTrigger>
                <SelectContent>
                  {options.map((account) => {
                    const Icon = resolveIcon(account.icon)
                    return (
                      <SelectItem key={account.id} value={account.id}>
                        <Icon className="size-3.5 shrink-0 text-muted-foreground" />
                        <span className="min-w-0 truncate">{account.name}</span>
                      </SelectItem>
                    )
                  })}
                </SelectContent>
              </Select>
            </div>

            {chosen && switching && (
              <div className="flex flex-col gap-3 rounded-lg bg-surface/60 p-3 text-[13px]">
                {ordersNetCents !== 0 && (
                  <p className="text-muted-foreground">
                    Your orders come to <Money cents={ordersNetCents} className="text-foreground" /> net, so{' '}
                    {chosen.name} will show <Money cents={projectedCents} className="text-foreground" />.
                    {previous && (
                      <>
                        {' '}
                        {previous.name} goes back up to{' '}
                        <Money cents={previous.balanceCents + ordersNetCents} className="text-foreground" />.
                      </>
                    )}
                  </p>
                )}
                <div className="flex flex-col gap-1.5">
                  <Label htmlFor="link-cash">Cash in {chosen.name} today</Label>
                  <div className="relative">
                    <Input
                      id="link-cash"
                      inputMode="decimal"
                      placeholder="Optional"
                      value={cash}
                      onChange={(event) => setCash(event.target.value)}
                      className="tabular pr-9"
                    />
                    <span className="pointer-events-none absolute top-1/2 right-3 -translate-y-1/2 text-subtle-foreground">
                      €
                    </span>
                  </div>
                  <p className="text-[12px] text-subtle-foreground">
                    If you fill this in, the opening balance is adjusted so the account matches it exactly.
                  </p>
                </div>
              </div>
            )}
          </>
        )}

        {error && <p className="text-[13px] text-destructive">{error}</p>}

        <DialogFooter className="sm:justify-between">
          {linkedId ? (
            <Button
              type="button"
              variant="ghost"
              className="gap-1.5 text-muted-foreground"
              disabled={saving}
              onClick={() => void save(null)}
            >
              <Unlink className="size-4" strokeWidth={1.75} />
              Unlink
            </Button>
          ) : (
            <span />
          )}
          <div className="flex gap-2">
            <Button type="button" variant="ghost" onClick={onClose}>
              Cancel
            </Button>
            {options.length > 0 && (
              <Button type="button" disabled={!switching || saving} onClick={() => void save(accountId)}>
                {saving ? 'Saving…' : 'Link account'}
              </Button>
            )}
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
