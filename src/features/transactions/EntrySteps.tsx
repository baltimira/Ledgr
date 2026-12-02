import { useCallback, useEffect, useRef, useState, type ReactNode } from 'react'
import { AnimatePresence, motion } from 'motion/react'
import { addDays, format, parseISO } from 'date-fns'
import { ArrowLeftRight, Check, ChevronLeft, ChevronRight, CircleOff, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Calendar } from '@/components/ui/calendar'
import { DialogClose, DialogDescription, DialogTitle } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { AmountPad } from '@/components/brand/AmountPad'
import { Money } from '@/components/brand/Money'
import { IconPicker } from '@/components/IconPicker'
import { usePrefersReducedMotion } from '@/hooks/usePrefersReducedMotion'
import { resolveIcon } from '@/lib/icons'
import { todayIso } from '@/lib/format'
import { DURATION, EASE } from '@/lib/motion'
import { cn } from '@/lib/utils'
import type { EntryMode } from './EntryDialog'

type Step = 'amount' | 'category' | 'account' | 'to' | 'details'

interface Choice {
  id: string
  name: string
  icon: string | null
  balanceCents?: number
}

export interface EntryStepsProps {
  mode: EntryMode
  modes: readonly { value: EntryMode; label: string; icon: typeof Check; tint: string }[]
  /** Absent while editing: an edit cannot move a record between kinds. */
  onSwitchMode?: (mode: EntryMode) => void
  editing: boolean
  amountCents: number
  setAmountCents: (cents: number) => void
  occurredOn: string
  setOccurredOn: (date: string) => void
  accountId: string
  setAccountId: (id: string) => void
  toAccountId: string
  setToAccountId: (id: string) => void
  categoryId: string
  setCategoryId: (id: string) => void
  name: string
  setName: (name: string) => void
  icon: string | null
  setIcon: (icon: string | null) => void
  note: string
  setNote: (note: string) => void
  accounts: Choice[]
  categories: Choice[]
  error: string | null
  pending: boolean
  submitLabel: string
  onSubmit: (event: React.FormEvent) => void
}

/*
 * The phone version of the entry dialog: one decision per screen, every
 * target a full-width tap, no popovers. Amount first, because it is the one
 * thing every entry needs; then each pick advances on its own. The last
 * screen is a summary whose rows jump back to any step, which is also where
 * an edit opens, so correcting one field is a single tap away.
 */
export function EntrySteps(props: EntryStepsProps) {
  const { mode, editing, accounts, categories } = props
  const isTransfer = mode === 'transfer'
  const order: Step[] = isTransfer
    ? ['amount', 'account', 'to', 'details']
    : ['amount', 'category', 'account', 'details']

  const [step, setStep] = useState<Step>(editing ? 'details' : 'amount')
  // Set when a summary row sent the user to a step, so the pick returns there
  // instead of walking the rest of the flow again.
  const [returnToDetails, setReturnToDetails] = useState(editing)
  const [direction, setDirection] = useState(1)
  const reducedMotion = usePrefersReducedMotion()

  /*
   * The summary opens with the keyboard up on the name, for a new entry. iOS
   * only raises the keyboard for a focus() made inside the tap itself, and the
   * name field does not exist yet at that moment, so the tap focuses this
   * stand-in and the field takes the focus over as it mounts. A focus handed
   * from one input to another keeps the keyboard open.
   */
  const keyboardProxy = useRef<HTMLInputElement>(null)
  const [focusName, setFocusName] = useState(false)
  const nameInput = useRef<HTMLInputElement>(null)

  // preventScroll: a plain focus scrolls the sheet to the field while the
  // step is still sliding in, which is what made the transition jump.
  useEffect(() => {
    if (step === 'details' && focusName) nameInput.current?.focus({ preventScroll: true })
  }, [step, focusName])

  /*
   * Each step has its own height, and the sheet is sized to its content, so a
   * step change used to snap the sheet to the new height under the slide. The
   * frame animates to the incoming step's measured height instead.
   */
  const [contentHeight, setContentHeight] = useState<number | 'auto'>('auto')
  const measure = useCallback((node: HTMLDivElement | null) => {
    if (!node) return
    const observer = new ResizeObserver(([entry]) => {
      if (entry) setContentHeight(entry.borderBoxSize[0]?.blockSize ?? node.offsetHeight)
    })
    observer.observe(node)
    return () => observer.disconnect()
  }, [])

  const go = (next: Step) => {
    setDirection(order.indexOf(next) >= order.indexOf(step) ? 1 : -1)
    setStep(next)
  }
  const advance = () => {
    const next = returnToDetails ? 'details' : order[order.indexOf(step) + 1]
    if (!next) return
    if (next === 'details' && !editing && !isTransfer && !props.name) {
      keyboardProxy.current?.focus()
      setFocusName(true)
    }
    go(next)
  }
  const back = () => {
    if (returnToDetails && step !== 'details') return go('details')
    const previous = order[order.indexOf(step) - 1]
    if (previous) go(previous)
  }
  const jump = (target: Step) => {
    setReturnToDetails(true)
    go(target)
  }

  const canGoBack = step !== order[0] && !(editing && step === 'details')
  const title = `${editing ? 'Edit' : 'New'} ${mode}`
  const heading: Record<Step, string> = {
    amount: title,
    category: 'Category',
    account: isTransfer ? 'From' : 'Account',
    to: 'To',
    details: title,
  }

  const category = categories.find((row) => row.id === props.categoryId)
  const account = accounts.find((row) => row.id === props.accountId)
  const toAccount = accounts.find((row) => row.id === props.toAccountId)

  return (
    <form onSubmit={props.onSubmit} className="flex min-h-0 flex-auto flex-col">
      <header className="flex h-11 shrink-0 items-center gap-1">
        <Button
          type="button"
          variant="ghost"
          size="icon"
          onClick={back}
          className={cn('-ml-2 size-10', !canGoBack && 'invisible')}
          aria-label="Back"
        >
          <ChevronLeft className="size-5" />
        </Button>
        <DialogTitle className="flex-1 text-center text-[17px]">{heading[step]}</DialogTitle>
        <DialogClose asChild>
          <Button type="button" variant="ghost" size="icon" className="-mr-2 size-10" aria-label="Close">
            <X className="size-5" />
          </Button>
        </DialogClose>
      </header>
      <input
        ref={keyboardProxy}
        aria-hidden
        tabIndex={-1}
        className="pointer-events-none fixed top-0 left-0 size-px text-[16px] opacity-0"
      />
      <DialogDescription className="sr-only">
        Enter an amount, then choose where it goes, one step at a time.
      </DialogDescription>

      <motion.div
        className="relative min-h-0 overflow-hidden"
        style={{ maxHeight: 'calc(92dvh - 5.5rem)' }}
        initial={false}
        animate={{ height: contentHeight }}
        transition={{ duration: reducedMotion ? 0 : DURATION.base, ease: EASE.out }}
      >
        <AnimatePresence mode="popLayout" initial={false} custom={direction}>
          <motion.div
            key={step}
            custom={direction}
            initial={reducedMotion ? { opacity: 0 } : { opacity: 0, x: direction * 40 }}
            animate={{ opacity: 1, x: 0 }}
            exit={reducedMotion ? { opacity: 0 } : { opacity: 0, x: direction * -40 }}
            transition={{ duration: DURATION.fast, ease: EASE.out }}
            className="h-full overflow-y-auto overscroll-contain"
          >
            <div ref={measure} className="flex flex-col pt-2">
              {step === 'amount' && (
                <div className="flex flex-1 flex-col gap-4">
                  {props.onSwitchMode && (
                    <div className="grid grid-cols-3 gap-1 rounded-xl border border-border bg-surface/60 p-1">
                      {props.modes.map((option) => (
                        <button
                          key={option.value}
                          type="button"
                          onClick={() => props.onSwitchMode?.(option.value)}
                          className={cn(
                            'flex h-10 items-center justify-center gap-1.5 rounded-lg text-[14px] font-medium transition-colors duration-150',
                            mode === option.value
                              ? 'border border-border bg-card text-foreground'
                              : 'text-muted-foreground',
                          )}
                        >
                          <option.icon
                            className={cn('size-4', mode === option.value && option.tint)}
                            strokeWidth={2.25}
                          />
                          {option.label}
                        </button>
                      ))}
                    </div>
                  )}
                  <AmountPad
                    cents={props.amountCents}
                    onChange={props.setAmountCents}
                    tone={mode === 'income' ? 'positive' : 'inherit'}
                  />
                  <Button
                    type="button"
                    size="lg"
                    className="mt-auto h-12 text-[15px]"
                    disabled={props.amountCents <= 0}
                    onClick={advance}
                  >
                    {returnToDetails ? 'Done' : 'Continue'}
                  </Button>
                </div>
              )}

              {step === 'category' && (
                <div className="grid grid-cols-3 gap-2 pb-2">
                  {categories.map((row) => (
                    <Tile
                      key={row.id}
                      choice={row}
                      selected={row.id === props.categoryId}
                      onSelect={() => {
                        props.setCategoryId(row.id)
                        advance()
                      }}
                    />
                  ))}
                  <Tile
                    choice={{ id: '', name: 'No category', icon: null }}
                    fallbackIcon={CircleOff}
                    muted
                    selected={!props.categoryId}
                    onSelect={() => {
                      props.setCategoryId('')
                      advance()
                    }}
                  />
                </div>
              )}

              {(step === 'account' || step === 'to') && (
                <div className="flex flex-col gap-2 pb-2">
                  {accounts
                    .filter((row) => step === 'account' || row.id !== props.accountId)
                    .map((row) => {
                      const selected = row.id === (step === 'account' ? props.accountId : props.toAccountId)
                      return (
                        <ChoiceRow
                          key={row.id}
                          choice={row}
                          selected={selected}
                          onSelect={() => {
                            if (step === 'account') {
                              props.setAccountId(row.id)
                              if (row.id === props.toAccountId) props.setToAccountId('')
                            } else {
                              props.setToAccountId(row.id)
                            }
                            advance()
                          }}
                        />
                      )
                    })}
                </div>
              )}

              {step === 'details' && (
                <div className="flex flex-1 flex-col gap-4">
                  <button
                    type="button"
                    onClick={() => jump('amount')}
                    className="flex flex-col items-center gap-1 rounded-xl py-2 active:bg-card"
                  >
                    <Money
                      cents={props.amountCents}
                      tone={mode === 'income' ? 'positive' : 'inherit'}
                      className="display-tight text-[40px] leading-none"
                    />
                    <span className="label-mono">Tap to change</span>
                  </button>

                  {!isTransfer && (
                    <div className="flex items-center gap-2">
                      <IconPicker
                        value={props.icon}
                        onChange={props.setIcon}
                        fallback={category?.icon ?? (mode === 'expense' ? 'receipt' : 'banknote')}
                      />
                      <Input
                        value={props.name}
                        onChange={(event) => props.setName(event.target.value)}
                        aria-label="Name"
                        placeholder="Name (optional)"
                        ref={nameInput}
                        enterKeyHint="done"
                        onKeyDown={(event) => {
                          // Return puts the keyboard away so the summary can be
                          // checked; saving stays a deliberate tap.
                          if (event.key === 'Enter') {
                            event.preventDefault()
                            event.currentTarget.blur()
                          }
                        }}
                        className="h-12 flex-1 text-[16px]"
                      />
                    </div>
                  )}

                  <div className="flex flex-col overflow-hidden rounded-xl border border-border bg-card">
                    {isTransfer ? (
                      <>
                        <SummaryRow label="From" onClick={() => jump('account')}>
                          <ChoiceLabel choice={account} empty="Pick an account" />
                        </SummaryRow>
                        <SummaryRow label="To" onClick={() => jump('to')}>
                          <ChoiceLabel choice={toAccount} empty="Pick an account" />
                        </SummaryRow>
                      </>
                    ) : (
                      <>
                        <SummaryRow label="Category" onClick={() => jump('category')}>
                          <ChoiceLabel choice={category} empty="No category" />
                        </SummaryRow>
                        <SummaryRow label="Account" onClick={() => jump('account')}>
                          <ChoiceLabel choice={account} empty="Pick an account" />
                        </SummaryRow>
                      </>
                    )}
                  </div>

                  <DateChoice value={props.occurredOn} onChange={props.setOccurredOn} />

                  {isTransfer && (
                    <Input
                      value={props.note}
                      onChange={(event) => props.setNote(event.target.value)}
                      aria-label="Note"
                      placeholder="Note (optional)"
                      className="h-12 text-[16px]"
                    />
                  )}

                  {props.error && <p className="text-[14px] text-destructive">{props.error}</p>}

                  <Button
                    type="submit"
                    size="lg"
                    className="mt-auto h-12 gap-1.5 text-[15px]"
                    disabled={props.pending}
                  >
                    {isTransfer && !editing ? (
                      <ArrowLeftRight className="size-4" strokeWidth={2.25} />
                    ) : (
                      <Check className="size-4" strokeWidth={2.25} />
                    )}
                    {props.pending ? 'Saving…' : props.submitLabel}
                  </Button>
                </div>
              )}
            </div>
          </motion.div>
        </AnimatePresence>
      </motion.div>
    </form>
  )
}

function Tile({
  choice,
  selected,
  onSelect,
  fallbackIcon,
  muted,
}: {
  choice: Choice
  selected: boolean
  onSelect: () => void
  fallbackIcon?: typeof Check
  muted?: boolean
}) {
  const Icon = fallbackIcon ?? resolveIcon(choice.icon)
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'flex h-[84px] flex-col items-center justify-center gap-2 rounded-xl border px-1.5 transition-[background-color,border-color,scale] duration-150 active:scale-[0.97]',
        selected ? 'border-accent-ink bg-card' : 'border-border bg-surface/60',
      )}
    >
      <Icon
        className={cn('size-5', muted ? 'text-subtle-foreground' : 'text-muted-foreground')}
        strokeWidth={1.75}
      />
      <span className="line-clamp-2 text-center text-[13px] leading-tight">{choice.name}</span>
    </button>
  )
}

function ChoiceRow({
  choice,
  selected,
  onSelect,
}: {
  choice: Choice
  selected: boolean
  onSelect: () => void
}) {
  const Icon = resolveIcon(choice.icon)
  return (
    <button
      type="button"
      onClick={onSelect}
      className={cn(
        'flex h-14 items-center gap-3 rounded-xl border px-4 text-left transition-[background-color,border-color,scale] duration-150 active:scale-[0.98]',
        selected ? 'border-accent-ink bg-card' : 'border-border bg-surface/60',
      )}
    >
      <Icon className="size-5 shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <span className="min-w-0 flex-1 truncate text-[15px] font-medium">{choice.name}</span>
      {choice.balanceCents !== undefined && (
        <Money cents={choice.balanceCents} className="text-[13px] text-muted-foreground" />
      )}
      {selected && <Check className="size-4 shrink-0 text-accent-ink" strokeWidth={2.5} />}
    </button>
  )
}

function SummaryRow({
  label,
  onClick,
  children,
}: {
  label: string
  onClick: () => void
  children: ReactNode
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      className="flex h-14 items-center gap-3 border-b border-border px-4 text-left last:border-b-0 active:bg-surface"
    >
      <span className="w-20 shrink-0 text-[14px] text-muted-foreground">{label}</span>
      <span className="min-w-0 flex-1">{children}</span>
      <ChevronRight className="size-4 shrink-0 text-subtle-foreground" />
    </button>
  )
}

function ChoiceLabel({ choice, empty }: { choice?: Choice; empty: string }) {
  if (!choice) return <span className="text-[15px] text-subtle-foreground">{empty}</span>
  const Icon = resolveIcon(choice.icon)
  return (
    <span className="flex min-w-0 items-center gap-2 text-[15px]">
      <Icon className="size-4 shrink-0 text-muted-foreground" strokeWidth={1.75} />
      <span className="truncate">{choice.name}</span>
    </span>
  )
}

/*
 * Today and yesterday cover nearly every entry, so they are one tap; any other
 * day opens a calendar inline rather than in a popover over the sheet.
 */
function DateChoice({ value, onChange }: { value: string; onChange: (date: string) => void }) {
  const today = todayIso()
  const yesterday = format(addDays(parseISO(today), -1), 'yyyy-MM-dd')
  const other = value !== today && value !== yesterday
  const [calendarOpen, setCalendarOpen] = useState(false)

  const chip = (active: boolean) =>
    cn(
      'h-11 flex-1 rounded-xl border text-[14px] font-medium transition-colors duration-150',
      active
        ? 'border-accent-ink bg-card text-foreground'
        : 'border-border bg-surface/60 text-muted-foreground',
    )

  return (
    <div className="flex flex-col gap-2">
      <div className="flex gap-2">
        <button
          type="button"
          className={chip(value === today)}
          onClick={() => {
            onChange(today)
            setCalendarOpen(false)
          }}
        >
          Today
        </button>
        <button
          type="button"
          className={chip(value === yesterday)}
          onClick={() => {
            onChange(yesterday)
            setCalendarOpen(false)
          }}
        >
          Yesterday
        </button>
        <button
          type="button"
          className={cn(chip(other), 'tabular')}
          onClick={() => setCalendarOpen((o) => !o)}
        >
          {other ? format(parseISO(value), 'dd/MM/yyyy') : 'Other…'}
        </button>
      </div>
      {calendarOpen && (
        <div className="flex justify-center rounded-xl border border-border bg-card">
          <Calendar
            mode="single"
            required
            weekStartsOn={1}
            defaultMonth={parseISO(value)}
            selected={parseISO(value)}
            onSelect={(date) => {
              if (!date) return
              onChange(format(date, 'yyyy-MM-dd'))
              setCalendarOpen(false)
            }}
            className="w-full bg-transparent [--cell-size:--spacing(10)] [&_button]:tabular"
            classNames={{
              month_caption:
                'flex h-(--cell-size) w-full items-center justify-center px-(--cell-size) heading-tight text-[15px]',
              weekday: 'label-mono flex-1 select-none pb-1',
              today: 'rounded-md font-semibold text-accent-ink',
            }}
          />
        </div>
      )}
    </div>
  )
}
