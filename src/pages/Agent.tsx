import { Sparkles } from 'lucide-react'
import { useNavigate } from 'react-router'
import { EmptyState } from '@/components/empty/EmptyState'

export function Agent() {
  const navigate = useNavigate()
  return (
    <div className="flex min-h-[420px] flex-col rounded-xl border border-border bg-card">
      <EmptyState
        icon={Sparkles}
        title="Bring your own agent"
        description="There is no chat inside Ledgr yet, but its MCP server lets Claude read the ledger and post to it."
        actionLabel="Connect Claude"
        onAction={() => navigate('/integrations')}
      />
    </div>
  )
}
