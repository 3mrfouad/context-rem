// context-rem's pure core: no `$`, no I/O. It decides where to cut a
// conversation, renders the older part for a cheap summarizer, builds the
// prompts, and builds the message that replaces the older part. Everything
// here works on plain data, so the same code ports to other harnesses.

import type { SessionMessage, ToolUseSummary } from 'claude-code'

// ---------------------------------------------------------------- settings

export type Settings = {
  /** Compact automatically once the prompt cache has expired. */
  idle: boolean
  /** Idle compaction only runs at or above this many context tokens. */
  idleMinTokens: number
  /** Recent turns kept word for word, up to about this many tokens. */
  keepTokens: number
  /** Model alias or id that writes the summary. */
  model: string
  /** Also answer /compact and Claude Code's automatic compaction. */
  replace: boolean
  /** Also answer subagents' and forks' compactions of their own transcripts. */
  agents: boolean
}

export const DEFAULTS: Settings = {
  idle: true,
  idleMinTokens: 100_000,
  keepTokens: 20_000,
  model: 'haiku',
  replace: true,
  agents: true,
}

export const BOUNDS = {
  keepTokens: { min: 0, max: 100_000 },
  idleMinTokens: { min: 20_000, max: 2_000_000 },
}

/** Fills defaults and clamps whatever the store held. */
export function normalizeSettings(raw: unknown): Settings {
  const r = (typeof raw === 'object' && raw !== null ? raw : {}) as Record<string, unknown>
  const num = (v: unknown, d: number, b: { min: number; max: number }) =>
    typeof v === 'number' && Number.isFinite(v) ? clamp(Math.round(v), b.min, b.max) : d
  return {
    idle: typeof r.idle === 'boolean' ? r.idle : DEFAULTS.idle,
    idleMinTokens: num(r.idleMinTokens, DEFAULTS.idleMinTokens, BOUNDS.idleMinTokens),
    keepTokens: num(r.keepTokens, DEFAULTS.keepTokens, BOUNDS.keepTokens),
    model: typeof r.model === 'string' && isModelList(r.model) ? r.model : DEFAULTS.model,
    replace: typeof r.replace === 'boolean' ? r.replace : DEFAULTS.replace,
    agents: typeof r.agents === 'boolean' ? r.agents : DEFAULTS.agents,
  }
}

export const isModelName = (s: string): boolean => /^[A-Za-z0-9][A-Za-z0-9.:_\-[\]/@]{0,99}$/.test(s)

/** Models to try in order, as in "haiku,sonnet": the next one writes the summary if one fails. */
export const modelsOf = (setting: string): string[] =>
  setting
    .split(',')
    .map(m => m.trim())
    .filter(m => m !== '')

export const isModelList = (s: string): boolean => {
  const models = modelsOf(s)
  return models.length >= 1 && models.length <= 4 && models.length === s.split(',').length && models.every(isModelName)
}

/** "haiku" or "haiku, then sonnet". */
export const describeModels = (setting: string): string => modelsOf(setting).join(', then ')

const clamp = (n: number, lo: number, hi: number) => Math.min(hi, Math.max(lo, n))

/** Parses "20000", "20k", "1.5m". */
export function parseTokens(s: string | undefined): number | undefined {
  if (s === undefined) return undefined
  const m = /^(\d+(?:\.\d+)?)\s*([km]?)$/i.exec(s.trim())
  if (!m) return undefined
  const unit = (m[2] ?? '').toLowerCase()
  const n = Number(m[1]) * (unit === 'k' ? 1_000 : unit === 'm' ? 1_000_000 : 1)
  return Number.isFinite(n) ? Math.round(n) : undefined
}

// ------------------------------------------------- the contract with the trigger

/** Instructions the trigger plugin sends start with this. */
export const MARKER = 'context-rem:'
/** The trigger's probe: answered with PROBE_OK, never compacted. */
export const PROBE = `${MARKER}probe`
export const PROBE_OK = 'context-rem: probe ok'
/** The hidden command the trigger plugin registers. */
export const TRIGGER_COMMAND = 'context-rem-trigger'

export type Reason = 'idle' | 'now'

/** Which of our own requests a compaction is, or undefined for anyone else's. */
export function reasonOf(instructions: string | undefined): Reason | 'probe' | undefined {
  const t = instructions?.trim()
  if (t === undefined || !t.startsWith(MARKER)) return undefined
  if (t === PROBE) return 'probe'
  return t === `${MARKER}idle` ? 'idle' : 'now'
}

/** What to say when context-rem can't run the trigger's command. */
export function startFailureText(error: string, model: string): string {
  if (/organization's mod can't call/.test(error)) {
    return (
      "can't start a compaction: context-rem is the organization's plugin here but context-rem-trigger isn't, " +
      "and an organization's plugin can't run a command a person's plugin registered. List context-rem-trigger@context-rem " +
      `in managed appendPlugins too (README: Install with managed settings). /compact still uses ${model}.`
    )
  }
  return `can't start a compaction (${error}). Is the context-rem-trigger plugin enabled? /compact still uses ${model}.`
}

// ----------------------------------------------------------------- tokens

/**
 * Characters per token, on the low side so estimates run high: recent Claude
 * tokenizers produce about 3 to 3.5 characters per token on prose, fewer on
 * code. Over-estimating keeps the kept tail and each summarizer call small.
 */
export const CHARS_PER_TOKEN = 3
export const tokensOfChars = (chars: number): number => Math.ceil(chars / CHARS_PER_TOKEN)

type Pairing = {
  /** tool_use ids answered by some user row's tool_result. */
  answered: Set<string>
  /** tool_use id -> index of the assistant row that made the call. */
  callRow: Map<string, number>
}

function pairingOf(rows: readonly SessionMessage[]): Pairing {
  const answered = new Set<string>()
  const callRow = new Map<string, number>()
  rows.forEach((row, i) => {
    for (const r of row.toolResults ?? []) answered.add(r.tool_use_id)
    if (row.role === 'assistant') for (const u of row.toolUses) callRow.set(u.tool_use_id, i)
  })
  return { answered, callRow }
}

/** Rough size of a row as the model reads it; a result is counted once. */
export function rowChars(row: SessionMessage, answered: ReadonlySet<string>): number {
  let n = row.text.length
  for (const u of row.toolUses) {
    n += u.tool.length + safeJson(u.input).length
    if (!answered.has(u.tool_use_id)) n += u.text?.length ?? 0
  }
  for (const r of row.toolResults ?? []) n += r.text.length
  return n + 16
}

export function estimateTokens(rows: readonly SessionMessage[]): number {
  const { answered } = pairingOf(rows)
  return tokensOfChars(rows.reduce((sum, row) => sum + rowChars(row, answered), 0))
}

// ------------------------------------------------------------------- plan

/** A user row the person (or the harness) wrote, not a tool result. */
export const isTextUserRow = (row: SessionMessage): boolean =>
  row.role === 'user' && (row.toolResults?.length ?? 0) === 0 && row.text.trim() !== ''

/** Below this, a summary saves too little to be worth a model call. */
export const MIN_HEAD_TOKENS = 3_000

export type Plan =
  | {
      ok: true
      /** Rows summarized: everything before the cut. */
      head: readonly SessionMessage[]
      /** Rows kept as they are, from the cut on. */
      tail: readonly SessionMessage[]
      headTokens: number
      tailTokens: number
    }
  | { ok: false; reason: string }

/**
 * Picks where to cut: the earliest point that keeps at most `keepTokens` of
 * recent rows, starts the kept part at a user text row, splits no tool call
 * from its result, and keeps every call still waiting on its result.
 */
export function planCompaction(rows: readonly SessionMessage[], keepTokens: number): Plan {
  const n = rows.length
  if (n === 0) return { ok: false, reason: 'the conversation is empty' }

  const { answered, callRow } = pairingOf(rows)

  // A call with no result yet must stay, with everything after it.
  let mustKeepFrom = n
  rows.forEach((row, i) => {
    if (row.role !== 'assistant') return
    for (const u of row.toolUses) {
      if (!answered.has(u.tool_use_id) && u.text === undefined) mustKeepFrom = Math.min(mustKeepFrom, i)
    }
  })

  // suffix[i]: estimated tokens of rows[i..]
  const suffix = new Array<number>(n + 1).fill(0)
  for (let i = n - 1; i >= 0; i--) suffix[i] = (suffix[i + 1] ?? 0) + tokensOfChars(rowChars(rows[i]!, answered))

  // earliestCall[i]: the earliest row whose call a result in rows[i..] answers.
  const earliestCall = new Array<number>(n + 1).fill(Number.POSITIVE_INFINITY)
  for (let i = n - 1; i >= 0; i--) {
    let v = earliestCall[i + 1] ?? Number.POSITIVE_INFINITY
    for (const r of rows[i]!.toolResults ?? []) {
      const at = callRow.get(r.tool_use_id)
      if (at !== undefined) v = Math.min(v, at)
    }
    earliestCall[i] = v
  }

  const isCut = (i: number): boolean =>
    i <= mustKeepFrom &&
    (earliestCall[i] ?? Number.POSITIVE_INFINITY) >= i &&
    (i === n || isTextUserRow(rows[i]!))

  let cut = -1
  for (let i = 1; i <= n; i++) {
    if (isCut(i) && (suffix[i] ?? 0) <= keepTokens) {
      cut = i
      break
    }
  }
  if (cut === -1) {
    // The tail has to be bigger than asked, to keep a call that is still running.
    for (let i = Math.min(n, mustKeepFrom); i >= 1; i--) {
      if (isCut(i)) {
        cut = i
        break
      }
    }
  }
  if (cut === -1) return { ok: false, reason: 'no safe place to cut while a tool call is still running' }

  const headTokens = (suffix[0] ?? 0) - (suffix[cut] ?? 0)
  if (headTokens < MIN_HEAD_TOKENS) return { ok: false, reason: 'too little history to be worth summarizing' }
  return { ok: true, head: rows.slice(0, cut), tail: rows.slice(cut), headTokens, tailTokens: suffix[cut] ?? 0 }
}

// --------------------------------------------------------------- render

const isLowSurrogate = (c: number) => c >= 0xdc00 && c <= 0xdfff

/** Shortens long text to its head and tail, never splitting a surrogate pair. */
export function clip(text: string, max: number): string {
  if (text.length <= max) return text
  let head = Math.ceil(max * 0.65)
  let tailStart = text.length - (max - head)
  if (head > 0 && isLowSurrogate(text.charCodeAt(head))) head -= 1
  if (tailStart < text.length && isLowSurrogate(text.charCodeAt(tailStart))) tailStart += 1
  const left = tailStart - head
  return `${text.slice(0, head)}\n…[${left} characters left out]…\n${text.slice(tailStart)}`
}

const REMINDER = /<system-reminder>[\s\S]*?<\/system-reminder>/g
export const stripReminders = (text: string): string => text.replace(REMINDER, '').trim()

const str = (v: unknown): string => (typeof v === 'string' ? v : v === undefined || v === null ? '' : safeJson(v))
const oneLine = (s: string, max: number) => clip(s.replace(/\s+/g, ' ').trim(), max)
const lineCount = (s: string) => (s === '' ? 0 : s.split('\n').length)

function safeJson(v: unknown): string {
  try {
    return JSON.stringify(v) ?? ''
  } catch {
    return ''
  }
}

/** File reads: their content is dropped, since the file can be read again. */
const READ_TOOLS = new Set(['Read', 'NotebookRead'])

function describeCall(u: ToolUseSummary): string {
  const i = (u.input ?? {}) as Record<string, unknown>
  switch (u.tool) {
    case 'Bash':
    case 'PowerShell':
    case 'Monitor':
      return `${u.tool}: ${oneLine(str(i.command), 400)}${i.description ? `   # ${oneLine(str(i.description), 120)}` : ''}`
    case 'Read':
      return `Read ${str(i.file_path)}${i.offset !== undefined ? ` (from line ${str(i.offset)})` : ''}`
    case 'Write':
      return `Write ${str(i.file_path)} (${lineCount(str(i.content))} lines)`
    case 'Edit':
      return `Edit ${str(i.file_path)}: «${oneLine(str(i.old_string), 160)}» → «${oneLine(str(i.new_string), 200)}»`
    case 'MultiEdit':
      return `MultiEdit ${str(i.file_path)} (${Array.isArray(i.edits) ? i.edits.length : 0} edits)`
    case 'NotebookEdit':
      return `NotebookEdit ${str(i.notebook_path)}`
    case 'Grep':
      return `Grep ${str(i.pattern)}${i.path ? ` in ${str(i.path)}` : ''}${i.glob ? ` (${str(i.glob)})` : ''}`
    case 'Glob':
      return `Glob ${str(i.pattern)}${i.path ? ` in ${str(i.path)}` : ''}`
    case 'WebFetch':
      return `WebFetch ${str(i.url)}${i.prompt ? ` — ${oneLine(str(i.prompt), 160)}` : ''}`
    case 'WebSearch':
      return `WebSearch ${str(i.query)}`
    case 'Agent':
    case 'Task':
      return `${u.tool}${i.subagent_type ? ` (${str(i.subagent_type)})` : ''}: ${oneLine(str(i.description ?? i.prompt), 300)}`
    case 'TodoWrite': {
      const todos = Array.isArray(i.todos) ? (i.todos as Array<Record<string, unknown>>) : []
      const mark = (s: unknown) => (s === 'completed' ? '[x]' : s === 'in_progress' ? '[~]' : '[ ]')
      return `TodoWrite:${todos.map(t => `\n    ${mark(t.status)} ${oneLine(str(t.content), 200)}`).join('')}`
    }
    default:
      return `${u.tool} ${clip(safeJson(i), 300)}`
  }
}

function describeResult(u: ToolUseSummary, result: { text: string; isError: boolean } | undefined): string | undefined {
  if (result === undefined) return '(no result yet)'
  const text = stripReminders(result.text)
  if (result.isError) return `ERROR: ${clip(text, 1500)}`
  if (READ_TOOLS.has(u.tool)) return `(content left out: ${lineCount(text)} lines; read the file again if needed)`
  if (u.tool === 'TodoWrite') return undefined
  if (u.tool === 'Agent' || u.tool === 'Task') return clip(text, 3000)
  if (u.tool === 'Write' || u.tool === 'Edit' || u.tool === 'MultiEdit' || u.tool === 'NotebookEdit') return clip(text, 200)
  if (u.tool === 'WebFetch' || u.tool === 'WebSearch') return clip(text, 1500)
  return text === '' ? '(no output)' : clip(text, 1200)
}

/**
 * Renders rows as a compact transcript for the summarizer: user and assistant
 * text kept (long text shortened), each tool call on one line with a shortened
 * result, file contents dropped, harness reminders removed.
 */
export function renderTranscript(rows: readonly SessionMessage[]): string[] {
  const results = new Map<string, { text: string; isError: boolean }>()
  for (const row of rows) for (const r of row.toolResults ?? []) results.set(r.tool_use_id, { text: r.text, isError: r.isError })

  const entries: string[] = []
  for (const row of rows) {
    if (row.role === 'user') {
      const text = stripReminders(row.text)
      if (text !== '') entries.push(`[user]\n${clip(text, 6000)}`)
      for (const r of row.toolResults ?? []) {
        // A result whose call is outside these rows: show it alone.
        if (!rows.some(x => x.role === 'assistant' && x.toolUses.some(u => u.tool_use_id === r.tool_use_id))) {
          entries.push(`[tool result]\n${clip(stripReminders(r.text), 1200)}`)
        }
      }
      continue
    }
    const lines: string[] = []
    const text = stripReminders(row.text)
    if (text !== '') lines.push(clip(text, 4000))
    for (const u of row.toolUses) {
      const answered =
        results.get(u.tool_use_id) ??
        (u.text !== undefined ? { text: u.text, isError: u.isError === true } : undefined)
      lines.push(`→ ${describeCall(u)}`)
      const res = describeResult(u, answered)
      if (res !== undefined) lines.push(`  ← ${res.replace(/\n/g, '\n    ')}`)
    }
    if (lines.length > 0) entries.push(`[assistant]\n${lines.join('\n')}`)
  }
  return entries
}

/**
 * Haiku 5.5 is priced five times higher for prompts over 100k tokens, so each
 * call's transcript stays under ~200k characters (about 70k tokens even at a
 * code-heavy 2.8 characters per token).
 */
export const CHUNK_CHARS = 200_000

/** Groups entries into chunks of at most `maxChars`, in order. */
export function chunkEntries(entries: readonly string[], maxChars: number = CHUNK_CHARS): string[] {
  const chunks: string[] = []
  let current = ''
  for (const entry of entries) {
    const piece = entry.length > maxChars ? clip(entry, maxChars) : entry
    if (current !== '' && current.length + piece.length + 2 > maxChars) {
      chunks.push(current)
      current = ''
    }
    current = current === '' ? piece : `${current}\n\n${piece}`
  }
  if (current !== '') chunks.push(current)
  return chunks
}

// ------------------------------------------------------------- prepared ahead

/**
 * Identifies a run of rows, so a summary prepared ahead of a compaction can
 * be reused if the conversation still starts with exactly those rows.
 */
export function rowsKey(rows: readonly SessionMessage[]): string {
  let h = 0x811c9dc5
  const feed = (s: string) => {
    for (let i = 0; i < s.length; i++) {
      h ^= s.charCodeAt(i)
      h = Math.imul(h, 0x01000193) >>> 0
    }
    h ^= 0xff
    h = Math.imul(h, 0x01000193) >>> 0
  }
  for (const r of rows) {
    feed(r.handle ?? r.uuid ?? '')
    feed(r.role)
    feed(r.text)
    for (const u of r.toolUses) feed(u.tool_use_id)
    for (const t of r.toolResults ?? []) feed(t.tool_use_id)
  }
  return `${rows.length}:${h.toString(16)}`
}

// ------------------------------------------------------------- state pack

/** Tools that change a file, and the input field that names it. */
const FILE_TOOLS: Record<string, string> = { Edit: 'file_path', MultiEdit: 'file_path', Write: 'file_path', NotebookEdit: 'notebook_path' }

const todoMark = (status: unknown) => (status === 'completed' ? '[x]' : status === 'in_progress' ? '[~]' : '[ ]')

/**
 * What a summary must not lose and a cheap summarizer might: the files that
 * were changed, the to-do list as last written, and the last tool error. Read
 * straight from the tool calls, so it costs nothing and can't be paraphrased.
 */
export type StatePack = { files: string[]; todos: string[]; lastError?: string }

export function statePackOf(rows: readonly SessionMessage[]): StatePack {
  const results = new Map<string, { text: string; isError: boolean }>()
  for (const row of rows) for (const r of row.toolResults ?? []) results.set(r.tool_use_id, { text: r.text, isError: r.isError })

  const files: string[] = []
  let todos: string[] = []
  const tasks = new Map<string, { subject: string; status: string }>()
  let lastList: 'todos' | 'tasks' | undefined
  let lastError: string | undefined

  for (const row of rows) {
    if (row.role !== 'assistant') continue
    for (const u of row.toolUses) {
      const input = (u.input ?? {}) as Record<string, unknown>
      const res = results.get(u.tool_use_id) ?? (u.text !== undefined ? { text: u.text, isError: u.isError === true } : undefined)
      const field = FILE_TOOLS[u.tool]
      const path = field === undefined ? undefined : input[field]
      if (typeof path === 'string' && path !== '' && res?.isError !== true) {
        const at = files.indexOf(path)
        if (at !== -1) files.splice(at, 1)
        files.push(path)
      }
      if (u.tool === 'TodoWrite' && Array.isArray(input.todos)) {
        todos = (input.todos as Array<Record<string, unknown>>).map(t => `${todoMark(t.status)} ${oneLine(str(t.content), 200)}`)
        lastList = 'todos'
      }
      if (u.tool === 'TaskCreate') {
        const id = /Task #(\S+) created/.exec(res?.text ?? '')?.[1]
        if (id !== undefined) tasks.set(id, { subject: str(input.subject ?? input.description), status: 'pending' })
        lastList = 'tasks'
      }
      if (u.tool === 'TaskUpdate') {
        const id = str(input.taskId)
        const task = tasks.get(id)
        if (task !== undefined) {
          if (input.status === 'deleted') tasks.delete(id)
          else {
            if (typeof input.status === 'string') task.status = input.status
            if (typeof input.subject === 'string') task.subject = input.subject
          }
        }
        lastList = 'tasks'
      }
      if (res?.isError === true) lastError = `${oneLine(describeCall(u), 200)} → ${oneLine(stripReminders(res.text), 600)}`
    }
  }
  const taskLines = [...tasks.values()].map(t => `${todoMark(t.status)} ${oneLine(t.subject, 200)}`)
  return { files: files.slice(-40), todos: lastList === 'tasks' ? taskLines : todos, lastError }
}

function stateBlock(p: StatePack | undefined): string[] {
  if (p === undefined || (p.files.length === 0 && p.todos.length === 0 && p.lastError === undefined)) return []
  const lines = ['', '<state>']
  if (p.files.length > 0) lines.push('Files changed in the summarized portion, oldest first:', ...p.files.map(f => `- ${f}`))
  if (p.todos.length > 0) lines.push('To-do list as last written:', ...p.todos)
  if (p.lastError !== undefined) lines.push('Last tool error in the summarized portion (it may have been fixed since):', p.lastError)
  lines.push('</state>')
  return lines
}

// ---------------------------------------------------------------- prompts

export const SUMMARY_SYSTEM = `You compress the older part of a coding-agent session (Claude Code) into a summary that the agent will read in place of those messages. The agent keeps its system prompt, the project's CLAUDE.md and the most recent messages word for word; everything else it knows about the earlier work will come from your summary. Write for that agent.

Keep:
- What the user wants: goals, requirements, explicit instructions, preferences and constraints. Quote short instructions exactly.
- Decisions that were made and why, including options the user rejected.
- The state of the work: what is done, what is in progress, what comes next.
- Exact identifiers: file paths, functions, types, commands, flags, config keys, error messages, versions, IDs, URLs and numbers.
- Errors that came up and how they were resolved, and approaches that failed and why, so they are not tried again.
- Facts learned about the codebase or environment that the agent would otherwise have to rediscover.

Leave out greetings, narration, file contents (files can be read again), long tool output, and anything later superseded (say what replaced it when that matters).

Never invent anything; where the transcript is unclear, say so. Use short bullet points. Reply with the summary only, inside <summary></summary>, under these headings, leaving out any heading that would be empty:

## Goal and requests
## Instructions and constraints
## Decisions
## Work done and current state
## Files
## Errors, failed attempts and gotchas
## Open threads and next steps`

const focusLine = (focus: string | undefined) =>
  focus ? `\nThe user asked this summary to focus on: ${clip(focus, 2000)}\n` : ''

export function chunkPrompt(chunk: string, part: number, parts: number, focus?: string, subagent = false): string {
  const whose = subagent
    ? "\nThis is a subagent's transcript: its first user message is the task its parent agent gave it. Keep that task, what the subagent has found or done so far, and what remains.\n"
    : ''
  const scope =
    parts === 1
      ? 'Below is the earlier part of the session, oldest first.'
      : `Below is part ${part} of ${parts} of the earlier part of the session, oldest first. Summarize only this part; the parts are merged afterwards.`
  return `${scope} Tool results are shortened and file contents are left out.\n${whose}${focusLine(focus)}\n<transcript>\n${chunk}\n</transcript>`
}

export function mergePrompt(partials: readonly string[], focus?: string): string {
  return mergePromptOf(partials, focus)
}

/** Merges a summary prepared earlier with a summary of what came after it. */
export function extendPrompt(earlier: string, later: string, focus?: string): string {
  return mergePromptOf([earlier, later], focus)
}

function mergePromptOf(partials: readonly string[], focus?: string): string {
  const parts = partials.map((p, i) => `<part n="${i + 1}">\n${p}\n</part>`).join('\n')
  return `Below are ${partials.length} summaries of consecutive parts of one session, oldest first. Merge them into one summary under the same headings. Where they disagree, the later part wins; drop repeats; keep every instruction and constraint from the user.\n${focusLine(focus)}\n<partial-summaries>\n${parts}\n</partial-summaries>`
}

/** The text inside the last <summary> block, or the reply itself if it has none. */
export function extractSummary(reply: string): string | undefined {
  const blocks = [...reply.matchAll(/<summary>([\s\S]*?)<\/summary>/gi)]
  const last = blocks.at(-1)?.[1]
  const text = (last ?? reply.replace(/<\/?summary>/gi, '')).trim()
  return text.length >= 80 ? text : undefined
}

// ------------------------------------------------- what replaces the older part

export const SUMMARY_PREFIX = 'This session is being continued from a previous conversation'
export const PLUGIN_TAG = 'context-rem plugin'

const MAX_MESSAGE_CHARS = 3_000
const MAX_MESSAGES_CHARS = 24_000
const ALWAYS_KEEP_FIRST = 2

/** The person's own words in a user row, or undefined for harness rows. */
export function typedText(raw: string): string | undefined {
  const t = stripReminders(raw)
  if (t === '' || t.startsWith(SUMMARY_PREFIX)) return undefined
  if (/^<local-command-(stdout|stderr|caveat)>/.test(t)) return undefined
  if (t.startsWith('Caveat: The messages below were generated by the user while running local commands')) return undefined
  if (/^<(bash-stdout|bash-stderr|task-notification)>/.test(t)) return undefined
  if (/^\[Request interrupted by user/.test(t)) return undefined
  const command = /<command-name>([^<]*)<\/command-name>/.exec(t)
  if (command) {
    const args = /<command-args>([\s\S]*?)<\/command-args>/.exec(t)?.[1]?.trim() ?? ''
    return args === '' ? undefined : `${(command[1] ?? '').trim()} ${args}`
  }
  const bash = /^<bash-input>([\s\S]*?)<\/bash-input>/.exec(t)
  if (bash) return `! ${(bash[1] ?? '').trim()}`
  return t
}

const escapeMessage = (s: string) => s.replace(/<\/message>/g, '<\\/message>')
const unescapeMessage = (s: string) => s.replace(/<\\\/message>/g, '</message>')

/** Messages a previous context-rem summary carried, so they survive again. */
export function carriedMessages(row: SessionMessage | undefined): string[] {
  if (row === undefined || row.role !== 'user') return []
  if (!row.text.startsWith(SUMMARY_PREFIX) || !row.text.includes(PLUGIN_TAG)) return []
  return messagesFromText(row.text)
}

/** The messages in a summary's <earlier-user-messages> block, if it has one. */
export function messagesFromText(text: string): string[] {
  const block = /<earlier-user-messages>([\s\S]*?)<\/earlier-user-messages>/.exec(text)?.[1] ?? ''
  return [...block.matchAll(/<message>([\s\S]*?)<\/message>/g)].map(m => unescapeMessage(m[1] ?? ''))
}

/** A summary without the blocks context-rem adds itself, to merge with a newer one. */
export function stripSummaryBlocks(text: string): string {
  return text
    .replace(/<earlier-user-messages>[\s\S]*?<\/earlier-user-messages>/g, '')
    .replace(/<state>[\s\S]*?<\/state>/g, '')
    .replace(/<\/?summary>/g, '')
    .trim()
}

export type EarlierMessages = {
  /** Kept messages, oldest first. */
  messages: string[]
  /** How many were left out for length. */
  omitted: number
  /** Where in `messages` the left-out ones were (before this index). */
  omittedAt: number
}

/**
 * Every message the person typed in the summarized rows, within a budget.
 * `carried` stands in for a previous summary's messages when the harness keeps
 * that summary outside the rows (Pi does).
 */
export function earlierUserMessages(head: readonly SessionMessage[], carried?: readonly string[]): EarlierMessages {
  const all = [
    ...(carried ?? carriedMessages(head[0])),
    ...head.filter(isTextUserRow).flatMap(row => {
      const t = typedText(row.text)
      return t === undefined ? [] : [t]
    }),
  ].map(m => clip(m, MAX_MESSAGE_CHARS))

  const total = all.reduce((sum, m) => sum + m.length, 0)
  if (total <= MAX_MESSAGES_CHARS) return { messages: all, omitted: 0, omittedAt: all.length }

  // Keep the first messages (they usually state the task) and the newest.
  const first = all.slice(0, ALWAYS_KEEP_FIRST)
  const rest = all.slice(ALWAYS_KEEP_FIRST)
  let budget = MAX_MESSAGES_CHARS - first.reduce((sum, m) => sum + m.length, 0)
  const newest: string[] = []
  for (let i = rest.length - 1; i >= 0; i--) {
    const m = rest[i]!
    if (m.length > budget) break
    budget -= m.length
    newest.unshift(m)
  }
  return { messages: [...first, ...newest], omitted: rest.length - newest.length, omittedAt: first.length }
}

/** The user message that stands in for the summarized rows. */
export function summaryRowText(p: { summary: string; model: string; state?: StatePack } & EarlierMessages): string {
  return [
    `${SUMMARY_PREFIX}. The summary below covers the earlier portion of the conversation; the messages after it are the most recent part of the conversation, unchanged.`,
    '',
    `The summary was written by ${p.model} (${PLUGIN_TAG}). File contents and long tool output from the earlier portion are not in it, so files need to be read again before they are edited.`,
    '',
    summaryBody(p),
  ].join('\n')
}

/** The summary, the state pack and the person's messages: what a harness stores as the compaction. */
export function summaryBody(p: { summary: string; state?: StatePack } & EarlierMessages): string {
  const lines = ['<summary>', p.summary.trim(), '</summary>', ...stateBlock(p.state)]
  if (p.messages.length > 0) {
    lines.push(
      '',
      '<earlier-user-messages>',
      `The user's messages from the summarized portion, oldest first, exactly as written${p.omitted > 0 ? `; ${p.omitted} from the middle are left out for length` : ''}:`,
    )
    p.messages.forEach((m, i) => {
      if (p.omitted > 0 && i === p.omittedAt) lines.push(`<omitted count="${p.omitted}"/>`)
      lines.push(`<message>${escapeMessage(m)}</message>`)
    })
    lines.push('</earlier-user-messages>')
  }
  return lines.join('\n')
}

// ------------------------------------------------------------------ format

/** Token counts as the API reports them for one call. */
export type Usage = {
  input_tokens: number
  output_tokens: number
  cache_read_input_tokens: number
  cache_creation_input_tokens: number
}

/** All input tokens of a call: uncached, read from cache and written to it. */
export const inputOf = (u: Usage): number => u.input_tokens + u.cache_read_input_tokens + u.cache_creation_input_tokens

export const formatTokens = (n: number): string =>
  n >= 1_000_000 ? `${trim(n / 1_000_000)}M` : n >= 1_000 ? `${trim(n / 1_000)}k` : String(Math.round(n))

const trim = (x: number) => (x >= 100 ? Math.round(x).toString() : x.toFixed(1).replace(/\.0$/, ''))

export const formatDuration = (ms: number): string => {
  const s = Math.max(0, Math.round(ms / 1000))
  if (s < 60) return `${s}s`
  const m = Math.round(s / 60)
  return m < 60 ? `${m}m` : `${Math.floor(m / 60)}h${m % 60 ? ` ${m % 60}m` : ''}`
}

// ----------------------------------------------------------------- report

/** What started a compaction: the idle timer or a cold resume, /ctx-rem now, /compact, or Claude Code. */
export type Trigger = 'idle' | 'now' | 'manual' | 'auto'

/** The summarizer's calls and tokens, exactly as the API reported them. */
export type Spend = { calls: number; input: number; output: number; model?: string }

export const NO_SPEND: Spend = { calls: 0, input: 0, output: 0 }

export const addSpend = (s: Spend, model: string | undefined, u: Usage): Spend => ({
  calls: s.calls + 1,
  input: s.input + inputOf(u),
  output: s.output + u.output_tokens,
  model: model ?? s.model,
})

/** Two spends added up, e.g. a prepared summary's and the one that extended it. */
export const plusSpend = (a: Spend, b: Spend): Spend => ({
  calls: a.calls + b.calls,
  input: a.input + b.input,
  output: a.output + b.output,
  model: b.model ?? a.model,
})

export type CompactionRecord = {
  at: number
  trigger: Trigger
  /** Who wrote the summary: context-rem, or Claude Code's own compaction. */
  by?: 'context-rem' | 'claude-code'
  /** Claude Code's own summarizer request, as the API reported it, when it ran. */
  mainUsage?: Usage
  /** Context tokens before: the last request's input, as Claude Code counted it. */
  before: number
  /** Context tokens after: the first request after it, as the API counted it. */
  after?: number
  /** The model whose loop this was, which would otherwise have written the summary. */
  mainModel: string
  /** A subagent's or fork's id when it compacted its own transcript; absent for the main conversation. */
  agentId?: string
  /** What the report calls that subagent: its type or name. */
  agentLabel?: string
  summarizer: Spend
  /** Main-conversation requests since, while this was the latest compaction. */
  requestsSince: number
}

/**
 * What a compaction measurably changed, in tokens.
 *
 * `fewerRead` counts only for idle compaction and a cold resume, which nothing
 * else would have done: every request since carried `before - after` fewer
 * tokens (the first one wrote them to the cache, the rest read them). For
 * /compact, /ctx-rem now and automatic compaction, Claude Code would have
 * compacted anyway; what changed is who wrote the summary, and `mainRead` is
 * the context the session's model would have read to write it.
 */
export type Effect = { reduction?: number; fewerRead: number; mainRead: number }

export function effectOf(r: CompactionRecord): Effect {
  const reduction = r.after === undefined ? undefined : Math.max(0, r.before - r.after)
  // Claude Code's own compactions are the baseline the others are measured against.
  if (r.by === 'claude-code') return { reduction, fewerRead: 0, mainRead: 0 }
  if (r.trigger !== 'idle') return { reduction, fewerRead: 0, mainRead: r.before }
  return { reduction, fewerRead: (reduction ?? 0) * r.requestsSince, mainRead: 0 }
}

export type SessionTotals = {
  at: number
  compactions: number
  fewerRead: number
  mainRead: number
  summarizerIn: number
  summarizerOut: number
  /** Claude Code's own compactions, measured: how many, and their request's tokens. */
  coreCompactions?: number
  coreIn?: number
  coreOut?: number
  /** This session's compactions, for /ctx-rem report json (the newest 50). */
  records?: CompactionRecord[]
}

export function totalsOf(at: number, records: readonly CompactionRecord[], spend: Spend): SessionTotals {
  const ours = records.filter(r => r.by !== 'claude-code')
  const core = records.filter(r => r.by === 'claude-code')
  const effects = ours.map(effectOf)
  return {
    at,
    compactions: ours.length,
    fewerRead: effects.reduce((n, e) => n + e.fewerRead, 0),
    mainRead: effects.reduce((n, e) => n + e.mainRead, 0),
    summarizerIn: spend.input,
    summarizerOut: spend.output,
    coreCompactions: core.length,
    coreIn: core.reduce((n, r) => n + (r.mainUsage ? inputOf(r.mainUsage) : 0), 0),
    coreOut: core.reduce((n, r) => n + (r.mainUsage?.output_tokens ?? 0), 0),
    records: records.slice(-50),
  }
}

const LABELS: Record<Trigger, string> = { idle: 'idle', now: '/ctx-rem now', manual: '/compact', auto: 'auto' }

/** "anthropic/claude-opus-5-5" → "opus-5-5": gateways prefix a provider. */
const short = (model: string | undefined) =>
  (model ?? '?').replace(/^.*\//, '').replace(/^claude-/, '').replace(/-\d{8}$/, '')

/** `/ctx-rem report json`: every stored session's compactions, for your own analysis. */
export function reportJson(sessions: ReadonlyArray<[string, SessionTotals]>): string {
  const iso = (ms: number) => new Date(ms).toISOString()
  return JSON.stringify(
    {
      version: 1,
      sessions: sessions.map(([id, t]) => ({
        id,
        updated: iso(t.at),
        compactions: (t.records ?? []).map(r => ({
          at: iso(r.at),
          by: r.by ?? 'context-rem',
          trigger: r.trigger,
          ...(r.agentId !== undefined && { subagent: r.agentLabel ?? r.agentId }),
          model: short(r.mainModel),
          before: r.before,
          after: r.after ?? null,
          requestsSince: r.requestsSince,
          ...(r.by === 'claude-code'
            ? { claudeCode: r.mainUsage ? { input: inputOf(r.mainUsage), output: r.mainUsage.output_tokens } : null }
            : { summarizer: { model: short(r.summarizer.model), calls: r.summarizer.calls, input: r.summarizer.input, output: r.summarizer.output } }),
        })),
      })),
    },
    null,
    2,
  )
}

/** `/ctx-rem report`: this session's compactions in tokens, and all sessions on this machine. */
export function reportText(p: {
  now: number
  records: readonly CompactionRecord[]
  spend: Spend
  lifetime?: { since: number; sessions: number } & Omit<SessionTotals, 'at' | 'records'>
}): string {
  const lines = ['report · this session']
  if (p.records.length === 0) lines.push('  No compactions yet.')
  for (const r of p.records) {
    const e = effectOf(r)
    const size = `${formatTokens(r.before)} → ${r.after === undefined ? '…' : formatTokens(r.after)}`
    const where =
      r.agentId === undefined
        ? LABELS[r.trigger]
        : `subagent${r.agentLabel ? ` (${r.agentLabel})` : ''} · ${r.trigger === 'manual' ? '/compact' : 'auto'}`
    lines.push(`  ${where} · ${formatDuration(p.now - r.at)} ago · context ${size} tokens`)
    if (r.by === 'claude-code') {
      lines.push(
        r.mainUsage
          ? `    by Claude Code (${short(r.mainModel)}): read ${formatTokens(inputOf(r.mainUsage))}, wrote ${formatTokens(r.mainUsage.output_tokens)} (measured)`
          : `    by Claude Code (${short(r.mainModel)}); it reported no token counts`,
      )
    } else if (r.trigger !== 'idle') {
      lines.push(`    summary by ${short(r.summarizer.model)} instead of ${short(r.mainModel)}, which would have read ~${formatTokens(r.before)}`)
    } else if (e.reduction === undefined) {
      lines.push('    measured after your next message')
    } else {
      lines.push(
        `    ${r.requestsSince} request${r.requestsSince === 1 ? '' : 's'} since, ${formatTokens(e.reduction)} fewer each: ≈${formatTokens(e.fewerRead)} fewer tokens read`,
      )
    }
  }
  if (p.spend.calls > 0) {
    lines.push(
      `  Summarizer (${short(p.spend.model)}): ${p.spend.calls} call${p.spend.calls === 1 ? '' : 's'} · ${formatTokens(p.spend.input)} tokens in · ${formatTokens(p.spend.output)} out`,
    )
  }
  const l = p.lifetime
  if (l !== undefined && l.sessions > 0) {
    lines.push(
      `  All sessions here since ${new Date(l.since).toISOString().slice(0, 10)}: ${l.sessions} session${l.sessions === 1 ? '' : 's'} · ${l.compactions} compaction${l.compactions === 1 ? '' : 's'}`,
      `    ≈${formatTokens(l.fewerRead)} fewer tokens read · ~${formatTokens(l.mainRead)} tokens your models didn't read to write summaries · summarizer ${formatTokens(l.summarizerIn)} in, ${formatTokens(l.summarizerOut)} out`,
    )
    if ((l.coreCompactions ?? 0) > 0) {
      lines.push(
        `    Claude Code's own compactions, measured: ${l.coreCompactions} · read ${formatTokens(l.coreIn ?? 0)}, wrote ${formatTokens(l.coreOut ?? 0)}`,
      )
    }
  }
  return lines.join('\n')
}
