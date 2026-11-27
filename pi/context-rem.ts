// context-rem for Pi: compaction summaries from a smaller model.
//
// The same core as the Claude Code plugin (../plugins/context-rem/hooks/core.ts)
// renders the older messages, builds the prompts, keeps every message the
// person typed and the state pack, and writes the summary body. This file
// adapts Pi's messages to that core and wires it to Pi's events:
//
// - session_before_compact: /compact and Pi's automatic compaction get a
//   summary from the configured models (Claude Haiku by default). Pi keeps the
//   recent messages itself, from its own cut point. If no model answers, Pi
//   compacts the usual way, except for compactions this extension started,
//   which are cancelled rather than handed to the main model.
// - Idle: after a run settles, a timer (5¼ minutes by default, the length of a
//   short prompt cache) compacts a large session. While Pi keeps the cache warm
//   it waits; when Pi stops warming, it compacts shortly after.
// - /ctx-rem: status, settings and a report of this session's compactions.

import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'

import type { ExtensionAPI, ExtensionContext } from '@earendil-works/pi-coding-agent'

import {
  CHUNK_CHARS,
  MARKER,
  SUMMARY_SYSTEM,
  chunkEntries,
  chunkPrompt,
  describeModels,
  earlierUserMessages,
  extendPrompt,
  extractSummary,
  formatTokens,
  isModelList,
  mergePrompt,
  messagesFromText,
  modelsOf,
  parseTokens,
  renderTranscript,
  statePackOf,
  stripSummaryBlocks,
  summaryBody,
} from '../plugins/context-rem/hooks/core.ts'

// ------------------------------------------------------------------ settings

export type PiSettings = {
  idle: boolean
  idleMinTokens: number
  idleMinutes: number
  /** "provider/model" specs, tried in order. */
  models: string
}

export const PI_DEFAULTS: PiSettings = {
  idle: true,
  idleMinTokens: 100_000,
  idleMinutes: 5.25,
  models: 'anthropic/claude-haiku-5-5',
}

const SETTINGS_FILE = path.join(os.homedir(), '.pi', 'agent', 'context-rem.json')

function loadSettings(file: string): PiSettings {
  try {
    const raw = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<PiSettings>
    return {
      idle: typeof raw.idle === 'boolean' ? raw.idle : PI_DEFAULTS.idle,
      idleMinTokens: typeof raw.idleMinTokens === 'number' ? raw.idleMinTokens : PI_DEFAULTS.idleMinTokens,
      idleMinutes: typeof raw.idleMinutes === 'number' && raw.idleMinutes > 0 ? raw.idleMinutes : PI_DEFAULTS.idleMinutes,
      models: typeof raw.models === 'string' && isModelList(raw.models) ? raw.models : PI_DEFAULTS.models,
    }
  } catch {
    return { ...PI_DEFAULTS }
  }
}

function saveSettings(file: string, settings: PiSettings): void {
  try {
    fs.mkdirSync(path.dirname(file), { recursive: true })
    fs.writeFileSync(file, `${JSON.stringify(settings, null, 2)}\n`)
  } catch {
    // settings then last for this session only
  }
}

// ------------------------------------------------------------------- adapter

type Row = {
  role: 'user' | 'assistant'
  text: string
  toolUses: Array<{ tool_use_id: string; tool: string; input: Record<string, unknown>; text?: string; isError?: boolean }>
  toolResults?: Array<{ tool_use_id: string; text: string; isError: boolean }>
}

type Block = { type?: string; text?: string; id?: string; name?: string; arguments?: unknown }

const textOf = (content: unknown): string =>
  typeof content === 'string'
    ? content
    : Array.isArray(content)
      ? (content as Block[])
          .filter(b => b?.type === 'text' && typeof b.text === 'string')
          .map(b => b.text)
          .join('\n')
      : ''

/** Pi's tool names and arguments, in the shape the shared core describes. */
function toolUseOf(block: Block): Row['toolUses'][number] {
  const args = (block.arguments ?? {}) as Record<string, unknown>
  const id = String(block.id ?? '')
  switch (block.name) {
    case 'read':
      return { tool_use_id: id, tool: 'Read', input: { file_path: args.path, offset: args.offset } }
    case 'bash':
      return { tool_use_id: id, tool: 'Bash', input: { command: args.command } }
    case 'write':
      return { tool_use_id: id, tool: 'Write', input: { file_path: args.path, content: args.content } }
    case 'edit': {
      const edits = Array.isArray(args.edits) ? (args.edits as Array<Record<string, unknown>>) : []
      return edits.length === 1
        ? { tool_use_id: id, tool: 'Edit', input: { file_path: args.path, old_string: edits[0]?.oldText, new_string: edits[0]?.newText } }
        : { tool_use_id: id, tool: 'MultiEdit', input: { file_path: args.path, edits } }
    }
    case 'grep':
      return { tool_use_id: id, tool: 'Grep', input: { pattern: args.pattern, path: args.path, glob: args.glob } }
    case 'find':
      return { tool_use_id: id, tool: 'Glob', input: { pattern: args.pattern, path: args.path } }
    default:
      return { tool_use_id: id, tool: String(block.name ?? 'tool'), input: args }
  }
}

/** Pi's agent messages as the rows the shared core works on. */
export function toRows(messages: readonly unknown[]): Row[] {
  const rows: Row[] = []
  for (const raw of messages) {
    const m = raw as { role?: string; content?: unknown; toolCallId?: string; isError?: boolean; command?: string; output?: string }
    if (m.role === 'user') rows.push({ role: 'user', text: textOf(m.content), toolUses: [] })
    else if (m.role === 'assistant') {
      const blocks = Array.isArray(m.content) ? (m.content as Block[]) : []
      rows.push({
        role: 'assistant',
        text: textOf(blocks),
        toolUses: blocks.filter(b => b?.type === 'toolCall').map(toolUseOf),
      })
    } else if (m.role === 'toolResult') {
      rows.push({
        role: 'user',
        text: '',
        toolUses: [],
        toolResults: [{ tool_use_id: String(m.toolCallId ?? ''), text: textOf(m.content), isError: m.isError === true }],
      })
    } else if (m.role === 'bashExecution' && typeof m.command === 'string') {
      // A command the person ran with Pi's ! prefix.
      rows.push({ role: 'user', text: `<bash-input>${m.command}</bash-input>`, toolUses: [] })
    } else if (typeof m.content === 'string' || Array.isArray(m.content)) {
      const text = textOf(m.content)
      if (text !== '') rows.push({ role: 'user', text, toolUses: [] })
    }
  }
  return rows
}

// --------------------------------------------------------------- summarizing

type PiUsage = {
  input: number
  output: number
  cacheRead: number
  cacheWrite: number
  totalTokens: number
  cost: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number }
}

const NO_USAGE: PiUsage = {
  input: 0,
  output: 0,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 0,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
}

const plus = (a: PiUsage, b: Partial<PiUsage> | undefined): PiUsage => ({
  input: a.input + (b?.input ?? 0),
  output: a.output + (b?.output ?? 0),
  cacheRead: a.cacheRead + (b?.cacheRead ?? 0),
  cacheWrite: a.cacheWrite + (b?.cacheWrite ?? 0),
  totalTokens: a.totalTokens + (b?.totalTokens ?? 0),
  cost: {
    input: a.cost.input + (b?.cost?.input ?? 0),
    output: a.cost.output + (b?.cost?.output ?? 0),
    cacheRead: a.cost.cacheRead + (b?.cost?.cacheRead ?? 0),
    cacheWrite: a.cost.cacheWrite + (b?.cost?.cacheWrite ?? 0),
    total: a.cost.total + (b?.cost?.total ?? 0),
  },
})

type Made = { ok: true; summary: string; model: string; usage: PiUsage; calls: number } | { ok: false; reason: string }

type Called = { ok: true; text: string; model: string; usage: Partial<PiUsage> | undefined } | { ok: false; reason: string }

/** One summarizer call, trying each configured model in turn. */
async function complete(ctx: ExtensionContext, models: string, prompt: string, maxTokens: number, signal: AbortSignal | undefined): Promise<Called> {
  const failures: string[] = []
  for (const spec of modelsOf(models)) {
    const slash = spec.indexOf('/')
    const model = slash > 0 ? ctx.modelRegistry.find(spec.slice(0, slash), spec.slice(slash + 1)) : undefined
    if (model === undefined) {
      failures.push(`${spec}: not configured in Pi`)
      continue
    }
    try {
      const reply = await ctx.modelRegistry.complete(
        model,
        { systemPrompt: SUMMARY_SYSTEM, messages: [{ role: 'user', content: [{ type: 'text', text: prompt }], timestamp: Date.now() }] },
        { maxTokens, signal, cacheRetention: 'none' },
      )
      const text = textOf(reply.content)
      if (reply.stopReason === 'error' || reply.stopReason === 'aborted' || text.trim() === '') {
        failures.push(`${spec}: ${reply.errorMessage ?? reply.stopReason ?? 'empty reply'}`)
        continue
      }
      return { ok: true, text, model: spec.slice(slash + 1).replace(/^claude-/, ''), usage: reply.usage as Partial<PiUsage> }
    } catch (err) {
      failures.push(`${spec}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return { ok: false, reason: `no summary model answered (${failures.join('; ') || 'cancelled'})` }
}

/** Summarizes rows (in parts if long), then merges with Pi's previous summary if there is one. */
export async function summarize(
  ctx: ExtensionContext,
  models: string,
  rows: Row[],
  focus: string | undefined,
  signal: AbortSignal | undefined,
  previous: string | undefined,
): Promise<Made> {
  const chunks = chunkEntries(renderTranscript(rows as never), CHUNK_CHARS)
  let usage = NO_USAGE
  let calls = 0
  let model = ''
  const take = (r: Extract<Called, { ok: true }>) => {
    usage = plus(usage, r.usage)
    calls += 1
    model = r.model
    return extractSummary(r.text)
  }

  let summary: string | undefined
  if (chunks.length === 0) {
    summary = undefined
  } else if (chunks.length === 1) {
    const r = await complete(ctx, models, chunkPrompt(chunks[0] as string, 1, 1, focus), 8_000, signal)
    if (!r.ok) return r
    summary = take(r)
  } else {
    const parts = await Promise.all(chunks.map((c, i) => complete(ctx, models, chunkPrompt(c, i + 1, chunks.length, focus), 6_000, signal)))
    const partials: string[] = []
    for (const r of parts) {
      if (!r.ok) return r
      const s = take(r)
      if (s === undefined) return { ok: false, reason: 'a summary model returned no usable summary' }
      partials.push(s)
    }
    const merged = await complete(ctx, models, mergePrompt(partials, focus), 8_000, signal)
    if (!merged.ok) return merged
    summary = take(merged)
  }

  const before = previous === undefined ? '' : stripSummaryBlocks(previous)
  if (before !== '') {
    if (summary === undefined) return { ok: true, summary: before, model, usage, calls }
    const merged = await complete(ctx, models, extendPrompt(before, summary), 8_000, signal)
    if (!merged.ok) return merged
    summary = take(merged)
  }
  return summary === undefined ? { ok: false, reason: 'a summary model returned no usable summary' } : { ok: true, summary, model, usage, calls }
}

// ------------------------------------------------------------------- report

type Compaction = {
  at: number
  by: 'context-rem' | 'pi'
  reason: string
  tokensBefore: number
  model?: string
  calls?: number
  input: number
  output: number
}

// ----------------------------------------------------------------- extension

export default function contextRem(pi: ExtensionAPI, options: { settingsFile?: string } = {}): void {
  const file = options.settingsFile ?? SETTINGS_FILE
  let settings = loadSettings(file)
  const records: Compaction[] = []
  let timer: ReturnType<typeof setTimeout> | undefined
  let warming: string | undefined
  let ourCompaction = false

  const cancelTimer = () => {
    if (timer !== undefined) clearTimeout(timer)
    timer = undefined
  }

  const arm = (ctx: ExtensionContext, ms: number) => {
    cancelTimer()
    if (!settings.idle) return
    timer = setTimeout(() => {
      timer = undefined
      if (!settings.idle || !ctx.isIdle() || warming === 'warm') return
      const tokens = ctx.getContextUsage()?.tokens
      if (tokens === null || tokens === undefined || tokens < settings.idleMinTokens) return
      ourCompaction = true
      ctx.compact({
        customInstructions: `${MARKER}idle`,
        onComplete: () => {
          ourCompaction = false
        },
        onError: err => {
          ourCompaction = false
          ctx.ui.notify(`context-rem: not compacted · ${err.message}`, 'warning')
        },
      })
    }, ms)
    ;(timer as { unref?: () => void }).unref?.()
  }

  pi.on('session_before_compact', async (event, ctx) => {
    const ours = ourCompaction || event.customInstructions?.trim().startsWith(MARKER) === true
    const focus = ours ? undefined : event.customInstructions?.trim() || undefined
    const prep = event.preparation
    const rows = toRows([...prep.messagesToSummarize, ...prep.turnPrefixMessages])
    if (rows.length === 0 && prep.previousSummary === undefined) return ours ? { cancel: true } : undefined

    const made = await summarize(ctx, settings.models, rows, focus, event.signal, prep.previousSummary)
    if (!made.ok) {
      ctx.ui.notify(`context-rem: ${made.reason}; ${ours ? 'not compacted' : 'Pi compacts with its own model instead'}`, 'warning')
      return ours ? { cancel: true } : undefined
    }
    const carried = prep.previousSummary === undefined ? [] : messagesFromText(prep.previousSummary)
    const earlier = earlierUserMessages(rows as never, carried)
    const summary = summaryBody({ summary: made.summary, state: statePackOf(rows as never), ...earlier })
    records.push({
      at: Date.now(),
      by: 'context-rem',
      reason: ours ? 'idle' : event.reason,
      tokensBefore: prep.tokensBefore,
      model: made.model,
      calls: made.calls,
      input: made.usage.input + made.usage.cacheRead + made.usage.cacheWrite,
      output: made.usage.output,
    })
    ctx.ui.notify(
      `context-rem: ${ours ? 'compacted while idle' : 'compacted'}: ${rows.length} older messages (~${formatTokens(prep.tokensBefore)} tokens of context) → summary by ${made.model} · summarizer ${formatTokens(made.usage.input + made.usage.cacheRead + made.usage.cacheWrite)} in, ${formatTokens(made.usage.output)} out`,
      'info',
    )
    return {
      compaction: {
        summary,
        firstKeptEntryId: prep.firstKeptEntryId,
        tokensBefore: prep.tokensBefore,
        usage: made.usage as never,
        details: { by: 'context-rem', model: made.model },
      },
    }
  })

  // Pi's own compactions, measured: the baseline for the report.
  pi.on('session_compact', async event => {
    cancelTimer()
    if (event.fromExtension) return
    const entry = event.compactionEntry as { tokensBefore?: number; usage?: Partial<PiUsage> }
    records.push({
      at: Date.now(),
      by: 'pi',
      reason: event.reason,
      tokensBefore: entry.tokensBefore ?? 0,
      input: (entry.usage?.input ?? 0) + (entry.usage?.cacheRead ?? 0) + (entry.usage?.cacheWrite ?? 0),
      output: entry.usage?.output ?? 0,
    })
  })

  pi.on('agent_start', async () => cancelTimer())
  pi.on('agent_settled', async (_event, ctx) => arm(ctx, settings.idleMinutes * 60_000))
  pi.on('cache_warming_decision', async (event, ctx) => {
    warming = event.action
    // Pi has stopped keeping the cache warm, so it will lapse: compact soon after.
    if (event.action === 'stop' && ctx.isIdle()) arm(ctx, 15_000)
  })
  pi.on('session_shutdown', async () => cancelTimer())

  pi.registerCommand('ctx-rem', {
    description: 'Compaction summaries from a smaller model: status, report, on/off, min, idle, model',
    handler: async (args, ctx) => {
      const [word = 'status', value] = args.trim().split(/\s+/).filter(Boolean)
      const sub = word.toLowerCase()
      const say = (text: string) => ctx.ui.notify(text, 'info')

      if (sub === 'on' || sub === 'off') {
        settings = { ...settings, idle: sub === 'on' }
        saveSettings(file, settings)
        if (!settings.idle) cancelTimer()
        return say(`context-rem: idle compaction ${sub}`)
      }
      if (sub === 'min') {
        const n = parseTokens(value)
        if (n === undefined || n < 20_000) return say('context-rem: give a token count of at least 20k, like /ctx-rem min 100k')
        settings = { ...settings, idleMinTokens: n }
        saveSettings(file, settings)
        return say(`context-rem: idle compaction at ≥${formatTokens(n)} tokens`)
      }
      if (sub === 'idle') {
        const minutes = Number(value)
        if (!Number.isFinite(minutes) || minutes <= 0) return say('context-rem: give minutes, like /ctx-rem idle 5.25 (or 60 with a long cache)')
        settings = { ...settings, idleMinutes: minutes }
        saveSettings(file, settings)
        return say(`context-rem: idle compaction after ${minutes} minutes`)
      }
      if (sub === 'model') {
        if (value === undefined || !isModelList(value) || !modelsOf(value).every(m => m.includes('/'))) {
          return say('context-rem: name provider/model, or a list tried in order, like /ctx-rem model anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5')
        }
        settings = { ...settings, models: value }
        saveSettings(file, settings)
        return say(`context-rem: summaries by ${describeModels(value)}`)
      }
      if (sub === 'report') {
        if (records.length === 0) return say('context-rem report: no compactions yet this session')
        const lines = ['context-rem report · this session']
        for (const r of records) {
          lines.push(
            r.by === 'pi'
              ? `  ${r.reason} · by Pi's own compaction · context ~${formatTokens(r.tokensBefore)} · it read ${formatTokens(r.input)}, wrote ${formatTokens(r.output)} (measured)`
              : `  ${r.reason} · context ~${formatTokens(r.tokensBefore)} · summary by ${r.model} in ${r.calls} call${r.calls === 1 ? '' : 's'} · read ${formatTokens(r.input)}, wrote ${formatTokens(r.output)}`,
          )
        }
        return say(lines.join('\n'))
      }
      const tokens = ctx.getContextUsage()?.tokens
      return say(
        [
          'context-rem',
          `  Context: ${tokens === null || tokens === undefined ? 'unknown until the next reply' : `${formatTokens(tokens)} tokens`}`,
          `  Summaries: ${describeModels(settings.models)}`,
          `  Idle compaction: ${settings.idle ? `on, after ${settings.idleMinutes} minutes, at ≥${formatTokens(settings.idleMinTokens)} tokens` : 'off'}`,
          `  This session: ${records.length} compaction${records.length === 1 ? '' : 's'} · /ctx-rem report`,
        ].join('\n'),
      )
    },
  })
}
