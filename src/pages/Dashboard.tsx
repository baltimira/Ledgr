import { motion } from 'motion/react'
import { NetWorthHero } from '@/features/analytics/components/NetWorthHero'
import { BalanceChart, FlowChart } from '@/features/analytics/components/FlowCharts'
import { CategoryDonut } from '@/features/analytics/components/CategoryDonut'
import { AccountsPanel } from '@/features/analytics/components/AccountsPanel'
import { BudgetPanel } from '@/features/analytics/components/BudgetPanel'
import { MonthPicker } from '@/components/MonthPicker'
import { useMonthParam } from '@/hooks/useMonthParam'
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { DASHBOARD_RANGES, useDashboardRange, type DashboardRange } from '@/features/analytics/range'
import { stagger } from '@/lib/motion'

export default function Dashboard() {
  const [month, setMonth] = useMonthParam()
  const [range, setRange] = useDashboardRange()

  return (
    <motion.div variants={stagger()} initial="hidden" animate="visible" className="flex flex-col gap-4">
      {/* How far back the time charts reach; the month picker sets where they end.
          One row is wider than a phone, so there they stack, each full width. */}
      <div className="flex flex-col gap-2 sm:flex-row sm:items-center sm:justify-end sm:gap-3">
        <Tabs value={range} onValueChange={(v) => setRange(v as DashboardRange)} className="w-full sm:w-auto">
          <TabsList aria-label="Chart range" className="w-full sm:w-fit">
            {DASHBOARD_RANGES.map((r) => (
              <TabsTrigger key={r} value={r} className="px-3 font-mono text-[11.5px]">
                {r}
              </TabsTrigger>
            ))}
          </TabsList>
        </Tabs>
        <MonthPicker month={month} onChange={setMonth} className="order-first sm:order-none" />
      </div>

      <NetWorthHero month={month} range={range} />

      <div className="grid grid-cols-1 gap-4 md:grid-cols-2 xl:grid-cols-3">
        <FlowChart month={month} range={range} kind="income" />
        <FlowChart month={month} range={range} kind="expense" />
        <BalanceChart month={month} range={range} />
      </div>

      <div className="grid grid-cols-1 gap-4 xl:grid-cols-2">
        <CategoryDonut month={month} kind="expense" />
        <CategoryDonut month={month} kind="income" />
      </div>

      <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
        <AccountsPanel />
        <BudgetPanel month={month} />
      </div>
    </motion.div>
  )
}
