import { format, parseISO, subMonths } from 'date-fns'
import { useParamState } from '@/hooks/useParamState'

/** How far back the dashboard's time charts reach from the picked month. */
export const DASHBOARD_RANGES = ['3M', '6M', '8M', '1Y', 'All'] as const
export type DashboardRange = (typeof DASHBOARD_RANGES)[number]

export function useDashboardRange() {
  return useParamState<DashboardRange>('range', '8M', DASHBOARD_RANGES)
}

const MONTHS = { '3M': 3, '6M': 6, '8M': 8, '1Y': 12 } as const

/** The `months` the monthly-totals API takes for a range. */
export function rangeMonths(range: DashboardRange): number | 'all' {
  return range === 'All' ? 'all' : MONTHS[range]
}

/** The first month a range shows when it ends at `month`, or null for All. */
export function rangeStart(range: DashboardRange, month: string): string | null {
  const months = rangeMonths(range)
  if (months === 'all') return null
  return format(subMonths(parseISO(`${month}-01`), months - 1), 'yyyy-MM')
}
