import { useEffect, useState } from 'react'
import { useQuery } from '@tanstack/react-query'
import { motion } from 'motion/react'
import { Check, Copy, Unplug } from 'lucide-react'
import { toast } from 'sonner'
import { GridMark } from '@/components/brand/GridMark'
import { Panel, PanelLoading } from '@/components/charts/Panel'
import { EmptyState } from '@/components/empty/EmptyState'
import { PageHeader } from '@/components/layout/PageHeader'
import { Button } from '@/components/ui/button'
import { Tabs, TabsContent, TabsList, TabsTrigger } from '@/components/ui/tabs'
import { api, MCP_URL } from '@/lib/api'
import { fadeUp, stagger, transition } from '@/lib/motion'
import { queryKeys } from '@/lib/queryKeys'
import type { McpStatus, McpToolSummary } from '@shared/types.ts'

const KEY_PLACEHOLDER = '<ACCESS_KEY>'

const ACCESS_GROUPS: { access: McpToolSummary['access']; label: string }[] = [
  { access: 'read', label: 'Read' },
  { access: 'write', label: 'Add and edit' },
  { access: 'delete', label: 'Delete and archive' },
]

function claudeCodeCommand(requiresKey: boolean) {
  const command = `claude mcp add --transport http --scope user ledgr ${MCP_URL}`
  return requiresKey ? `${command} \\\n  --header "Authorization: Bearer ${KEY_PLACEHOLDER}"` : command
}

function claudeDesktopConfig(requiresKey: boolean) {
  const args = ['-y', 'mcp-remote', MCP_URL]
  const ledgr = requiresKey
    ? {
        command: 'npx',
        args: [...args, '--header', 'Authorization:${LEDGR_AUTH}'],
        env: { LEDGR_AUTH: `Bearer ${KEY_PLACEHOLDER}` },
      }
    : { command: 'npx', args }
  return JSON.stringify({ mcpServers: { ledgr } }, null, 2)
}

export default function Integrations() {
  const status = useQuery({ queryKey: queryKeys.mcp(), queryFn: api.mcp.status })

  return (
    <motion.div variants={stagger()} initial="hidden" animate="visible" className="flex flex-col gap-5">
      <PageHeader title="Integrations" />

      {status.isPending ? (
        <PanelLoading height={280} />
      ) : status.isError ? (
        <motion.div
          variants={fadeUp}
          transition={transition}
          className="flex min-h-[320px] flex-col overflow-hidden rounded-xl border border-border bg-card"
        >
          <EmptyState
            icon={Unplug}
            title="Could not check the MCP server"
            description={`${status.error.message}. If you just updated the app, the API may need deploying too.`}
            actionLabel="Try again"
            onAction={() => void status.refetch()}
          />
        </motion.div>
      ) : (
        <>
          <ServerCard status={status.data} />
          <ConnectPanel requiresKey={status.data.requiresKey} />
          <ToolsPanel tools={status.data.tools} />
        </>
      )}
    </motion.div>
  )
}

function ServerCard({ status }: { status: McpStatus }) {
  return (
    <motion.section
      variants={fadeUp}
      transition={transition}
      className="flex flex-col gap-4 rounded-xl border border-border bg-card p-4"
    >
      <div className="flex flex-wrap items-center gap-3">
        <div className="grid size-10 shrink-0 place-items-center rounded-lg border border-border bg-surface">
          <GridMark size={18} />
        </div>
        <div className="min-w-0 flex-1">
          <h2 className="heading-tight text-[15px]">MCP server</h2>
          <p className="text-[13px] text-muted-foreground">
            Lets Claude and other agents read your ledger and post to it.
          </p>
        </div>
        <span className="flex items-center gap-2 text-[13px] text-accent-ink">
          <span aria-hidden className="size-2 rounded-[2px] bg-emerald" />
          Running
        </span>
      </div>

      <div className="flex items-center gap-2 rounded-lg border border-border bg-muted py-1 pr-1 pl-3">
        <code className="min-w-0 flex-1 font-mono text-[12.5px] break-all">{MCP_URL}</code>
        <CopyButton text={MCP_URL} label="Copy server address" />
      </div>

      <p className="text-[12.5px] text-muted-foreground">
        {status.requiresKey
          ? 'Protected by the same access key you use to unlock Ledgr.'
          : 'This local server has no access key set, so it needs none to connect.'}
      </p>
    </motion.section>
  )
}

function ConnectPanel({ requiresKey }: { requiresKey: boolean }) {
  return (
    <Panel title="Connect Claude" bodyClassName="px-4 pb-4">
      <Tabs defaultValue="code" className="gap-3">
        <TabsList>
          <TabsTrigger value="code">Claude Code</TabsTrigger>
          <TabsTrigger value="desktop">Claude Desktop</TabsTrigger>
        </TabsList>
        <TabsContent value="code" className="flex flex-col gap-3">
          <p className="text-[13px] text-muted-foreground">Run this in a terminal.</p>
          <Snippet text={claudeCodeCommand(requiresKey)} label="Copy command" />
        </TabsContent>
        <TabsContent value="desktop" className="flex flex-col gap-3">
          <p className="text-[13px] text-muted-foreground">
            Add this under Settings → Developer → Edit Config, then restart Claude. It needs Node.js installed.
          </p>
          <Snippet text={claudeDesktopConfig(requiresKey)} label="Copy config" />
        </TabsContent>
      </Tabs>
      <p className="mt-3 text-[12.5px] text-muted-foreground">
        {requiresKey && (
          <>
            Replace <code className="font-mono text-foreground">{KEY_PLACEHOLDER}</code> with your access key.{' '}
          </>
        )}
        claude.ai and the Claude mobile app are not supported yet.
      </p>
    </Panel>
  )
}

function ToolsPanel({ tools }: { tools: McpToolSummary[] }) {
  return (
    <Panel
      title="What an agent can do"
      action={<span className="tabular text-[12px] text-muted-foreground">{tools.length} tools</span>}
      bodyClassName="px-4 pb-4"
    >
      <div className="grid gap-x-8 gap-y-6 pt-2 lg:grid-cols-3">
        {ACCESS_GROUPS.map(({ access, label }) => {
          const group = tools.filter((tool) => tool.access === access)
          return (
            <section key={access}>
              <h3 className="flex items-center justify-between border-b border-border pb-2 text-[12.5px] font-semibold">
                {label}
                <span className="tabular font-normal text-muted-foreground">{group.length}</span>
              </h3>
              <ul className="flex flex-col gap-2 pt-3">
                {group.map((tool) => (
                  <li key={tool.name} className="text-[13px] text-muted-foreground">
                    {tool.title}
                  </li>
                ))}
              </ul>
            </section>
          )
        })}
      </div>
    </Panel>
  )
}

function Snippet({ text, label }: { text: string; label: string }) {
  return (
    <div className="flex items-start gap-2 rounded-lg border border-border bg-muted p-1 pl-3">
      <pre className="min-w-0 flex-1 overflow-x-auto py-2 font-mono text-[12.5px] leading-relaxed">{text}</pre>
      <CopyButton text={text} label={label} />
    </div>
  )
}

function CopyButton({ text, label }: { text: string; label: string }) {
  const [copied, setCopied] = useState(false)

  useEffect(() => {
    if (!copied) return
    const timer = setTimeout(() => setCopied(false), 1600)
    return () => clearTimeout(timer)
  }, [copied])

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text)
      setCopied(true)
    } catch {
      toast.error('Could not copy. Select the text instead.')
    }
  }

  return (
    <Button variant="ghost" size="icon-sm" onClick={() => void copy()} aria-label={copied ? 'Copied' : label}>
      {copied ? <Check className="text-accent-ink" /> : <Copy />}
    </Button>
  )
}
