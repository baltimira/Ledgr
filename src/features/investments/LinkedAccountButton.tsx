import { useEffect, useState } from 'react'
import { Link2, Unlink } from 'lucide-react'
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
import { Label } from '@/components/ui/label'
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@/components/ui/select'
import { DynamicIcon } from '@/components/brand/DynamicIcon'
import { Money } from '@/components/brand/Money'
import { useAccounts } from '@/features/accounts/hooks'
import { useLinkInvestmentAccount, usePortfolioSummary } from '@/features/investments/hooks'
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
  const link = useLinkInvestmentAccount()
  const [accountId, setAccountId] = useState<string>('')

  useEffect(() => {
    if (open) setAccountId(linkedId ?? '')
  }, [open, linkedId])

  const options = accounts.data ?? []
  const save = (next: string | null) =>
    link.mutate(
      { accountId: next },
      {
        onSuccess: () => {
          const name = options.find((a) => a.id === next)?.name
          toast.success(next ? `Investments linked to ${name ?? 'account'}` : 'Investments unlinked')
          onClose()
        },
        onError: (error) =>
          toast.error('Could not save the link', {
            description: error.message,
          }),
      },
    )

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

        <DialogFooter className="sm:justify-between">
          {linkedId ? (
            <Button
              type="button"
              variant="ghost"
              className="gap-1.5 text-muted-foreground"
              disabled={link.isPending}
              onClick={() => save(null)}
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
            <Button
              type="button"
              disabled={!accountId || accountId === linkedId || link.isPending}
              onClick={() => save(accountId)}
            >
              {link.isPending ? 'Saving…' : 'Link account'}
            </Button>
          </div>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  )
}
