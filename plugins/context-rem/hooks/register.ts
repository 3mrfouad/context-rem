// context-rem: cheap compaction for long Claude Code sessions.
//
// - Answers every compaction of the main conversation (/compact, Claude
//   Code's automatic one, and its idle one) with a summary written by a cheap
//   model, keeping the most recent turns and every message the person typed
//   word for word. If the cheap model fails, /compact and the automatic
//   compaction fall back to Claude Code's own.
// - In an interactive terminal, compacts on its own once the session has gone
//   idle long enough for the prompt cache to expire, or when a session is
//   resumed with its cache expired, so the next turn re-caches a small context
//   instead of the whole session. A mod never hears a compaction it starts
//   itself, so that request goes through the companion plugin
//   context-rem-trigger.
// - Records what each compaction changed, in tokens; /ctx-rem report shows it.

import type {
  EngineInterface,
  On,
  SessionCompactInput,
  SessionCompactResult,
  SessionMessage,
} from 'claude-code'

import {
  BOUNDS,
  CHUNK_CHARS,
  type CompactionRecord,
  DEFAULTS,
  MARKER,
  NO_SPEND,
  PROBE_OK,
  type Reason,
  type SessionTotals,
  type Settings,
  type Spend,
  SUMMARY_SYSTEM,
  TRIGGER_COMMAND,
  type Trigger,
  addSpend,
  plusSpend,
  chunkEntries,
  chunkPrompt,
  earlierUserMessages,
  estimateTokens,
  extendPrompt,
  extractSummary,
  formatDuration,
  formatTokens,
  inputOf,
  describeModels,
  isModelList,
  modelsOf,
  mergePrompt,
  normalizeSettings,
  parseTokens,
  planCompaction,
  reasonOf,
  renderTranscript,
  reportJson,
  reportText,
  rowsKey,
  startFailureText,
  statePackOf,
  summaryRowText,
  tokensOfChars,
  totalsOf,
} from './core'

const SETTINGS_KEY = 'settings'
const REPORTS_KEY = 'reports'
const MAX_REPORTS = 200
/** Fire this long after the cache's expiry, so it has surely lapsed. */
const IDLE_GRACE_MS = 15_000
const UNKNOWN_CACHE_TTL_MS = 3_600_000
const CALL_TIMEOUT_MS = 240_000
const PART_MAX_TOKENS = 6_000
const FINAL_MAX_TOKENS = 8_000

let settings: Settings = { ...DEFAULTS }
/** Only an interactive terminal session can start a compaction from a plugin. */
let canStart = true
/** A turn has ended since the last compaction: there is something to compact. */
let activeSinceCompaction = false
let idleTimer: { cancel: () => void } | undefined
/** Context size a resumed session reported before its first reply. */
let resumeTokens: number | undefined
/** This conversation's compactions and summarizer spend, for /ctx-rem report. */
let records: CompactionRecord[] = []
let spend: Spend = NO_SPEND
let sessionId: string | undefined
/**
 * A summary made while Claude Code prepared ahead of a compaction, per loop
 * ('main' or a subagent's id): reused when the compaction runs, if the
 * conversation still starts with the rows it covered.
 */
type Prepared = { key: string; length: number; summary: string; model: string; spend: Spend }
const prepared = new Map<string, Prepared>()
/** Each subagent's model and context size, from its latest request. */
const agentModels = new Map<string, string>()
const agentSizes = new Map<string, number>()

export function register(on: On): void {
  on('session.start', async ($, e, next) => {
    idleTimer?.cancel()
    idleTimer = undefined
    activeSinceCompaction = false
    resumeTokens = undefined
    records = []
    spend = NO_SPEND
    sessionId = undefined
    agentModels.clear()
    agentSizes.clear()
    prepared.clear()
    canStart = e.isInteractive && e.surface === 'terminal'
    try {
      settings = normalizeSettings(await $.store.get(SETTINGS_KEY))
    } catch {
      settings = { ...DEFAULTS }
    }
    try {
      await $.command.register({
        name: 'ctx-rem',
        description: 'Cheap compaction: status, report, now, on/off, keep, min, model, replace, agents',
        argumentHint: '[status|report|now|on|off|keep <tokens>|min <tokens>|model <name>|replace on|off|agents on|off]',
      })
    } catch (err) {
      $.ui.log(`could not add /ctx-rem (${errorText(err)}); compaction still uses ${settings.model}`)
    }
    return next(e)
  })

  // ------------------------------------------------------------ compaction

  on('session.compact', async ($, e, next) => {
    // A subagent or fork compacting its own transcript: summarized the same
    // way unless /ctx-rem agents off. It never touches the main conversation's
    // idle state, and falls back to Claude Code's own compaction.
    const agentId = e.agentId
    if (agentId !== undefined && !settings.agents) return viaCore($, e, next)

    const ours = agentId === undefined ? reasonOf(e.instructions) : undefined
    if (ours === 'probe') return { skip: PROBE_OK }
    if (agentId === undefined && ours === undefined && !settings.replace) return viaCore($, e, next)

    // Ours must never fall back to Claude Code's own (main-model) compaction.
    const mayFallBack = ours === undefined
    const focus = ours === undefined ? e.instructions?.trim() || undefined : undefined

    const plan = planCompaction(e.messages, settings.keepTokens)
    if (!plan.ok) {
      if (ours === 'now') $.ui.log(`not compacted · ${plan.reason}`)
      if (!mayFallBack) return { skip: `context-rem: ${plan.reason}` }
      return viaCore($, e, next)
    }

    const [usage, model] = await Promise.all([$.session.usage(), $.session.model()])
    const loop = agentId ?? 'main'
    const ready = prepared.get(loop)
    const reuse =
      ready !== undefined && focus === undefined && ready.length <= plan.head.length && rowsKey(e.messages.slice(0, ready.length)) === ready.key
    const made = reuse
      ? await extend($, ready, plan.head.slice(ready.length), next.signal, agentId !== undefined)
      : await summarize($, plan.head, focus, next.signal, agentId !== undefined)
    if (!made.ok) {
      if (mayFallBack) {
        $.ui.log(`${made.reason}; Claude Code compacts with its own model instead`)
        return viaCore($, e, next)
      }
      if (ours === 'now') $.ui.log(`not compacted · ${made.reason}`)
      return { skip: `context-rem: ${made.reason}` }
    }

    if (e.trigger === 'precompute') {
      // Claude Code is preparing ahead of a compaction: keep this summary so
      // the compaction itself only has to summarize what comes after it.
      prepared.set(loop, { key: rowsKey(plan.head), length: plan.head.length, summary: made.summary, model: made.model, spend: made.spend })
      $.ui.log(
        `summary prepared ahead of the coming compaction: ${plan.head.length} older messages (~${formatTokens(plan.headTokens)} tokens), by ${made.model}`,
      )
    } else {
      prepared.delete(loop)
    }

    const earlier = earlierUserMessages(plan.head)
    const text = summaryRowText({ summary: made.summary, model: made.model, state: statePackOf(plan.head), ...earlier })
    const summaryRow: SessionMessage = { role: 'user', text, toolUses: [] }

    const record: CompactionRecord = {
      at: await $.clock.now(),
      trigger: (ours ?? (e.trigger === 'auto' ? 'auto' : 'manual')) as Trigger,
      before:
        agentId === undefined
          ? (usage.context.tokens ?? resumeTokens ?? estimateTokens(e.messages))
          : (agentSizes.get(agentId) ?? estimateTokens(e.messages)),
      mainModel: agentId === undefined ? model : (agentModels.get(agentId) ?? model),
      summarizer: made.spend,
      requestsSince: 0,
      ...(agentId !== undefined && { agentId, agentLabel: await agentLabelOf($, agentId) }),
    }
    if (e.trigger === 'precompute') return { messages: [summaryRow, ...plan.tail] }
    records.push(record)
    if (agentId === undefined) noteCompacted()
    const what =
      agentId !== undefined
        ? `compacted a subagent${record.agentLabel ? ` (${record.agentLabel})` : ''}`
        : record.trigger === 'idle'
          ? 'compacted while idle'
          : 'compacted'
    $.ui.log(
      `${what}${reuse ? ' (summary prepared ahead)' : ''}: ${plan.head.length} older messages ` +
        `(~${formatTokens(plan.headTokens)} tokens) → ~${formatTokens(tokensOfChars(text.length))}-token summary by ${made.model}; ` +
        `kept the last ${plan.tail.length} (~${formatTokens(plan.tailTokens)}) word for word · ` +
        `summarizer ${formatTokens(made.spend.input)} in, ${formatTokens(made.spend.output)} out`,
    )
    await saveReport($)
    return { messages: [summaryRow, ...plan.tail] }
  }).catch(($, e, next) => {
    // Never let our own request fall through to a main-model compaction.
    if (e.agentId === undefined && reasonOf(e.instructions) !== undefined) {
      return { skip: `context-rem: ${next.error.kind === 'timeout' ? 'timed out' : 'failed'} (${next.error.message})` }
    }
    return next(e)
  })

  // --------------------------------------------------------- turns and idle

  // Each request: the first after a compaction gives its exact size, and the
  // main conversation's count toward the report. A subagent's also give its
  // model and size, for when it compacts.
  on('turn.step', async function* ($, e, next) {
    const result = yield* next(e)
    if (!result.usage) return result
    const size = inputOf(result.usage)
    const latest = latestFor(e.agentId)
    if (e.agentId !== undefined) {
      agentModels.set(e.agentId, e.model)
      agentSizes.set(e.agentId, size)
      if (latest !== undefined) latest.after ??= size
    } else if (latest !== undefined) {
      latest.after ??= size
      latest.requestsSince += 1
    }
    return result
  })

  on('turn.complete', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined) return result
    activeSinceCompaction = true
    if (records.length > 0) await saveReport($)
    await armIdle($)
    return result
  })

  // A resumed session whose cache has expired: compact before the first turn
  // re-caches all of it.
  on('classic.SessionStart', async ($, e, next) => {
    const result = await next(e)
    const isResume = e.source === 'resume' || e.source === 'fork'
    if (isResume) resumeTokens = e.context_tokens
    if (
      canStart &&
      settings.idle &&
      isResume &&
      e.prompt_cache_likely_expired === true &&
      (e.context_tokens ?? 0) >= settings.idleMinTokens
    ) {
      $.clock.after(0, () => {
        void requestCompaction($, 'idle')
      })
    }
    return result
  })

  on('session.end', async ($, e, next) => {
    // The conversation is being swapped (/clear, /resume, exit): file its report, then forget it.
    idleTimer?.cancel()
    idleTimer = undefined
    activeSinceCompaction = false
    resumeTokens = undefined
    const toSave = records.length > 0 || spend.calls > 0
    const saving = toSave ? saveReport($) : Promise.resolve()
    records = []
    spend = NO_SPEND
    sessionId = undefined
    agentModels.clear()
    agentSizes.clear()
    prepared.clear()
    await saving
    return next(e)
  })

  // ------------------------------------------------------------ /ctx-rem

  on('command.run', { command: 'ctx-rem' }, async ($, e) => {
    const [word = 'status', value] = e.args.trim().split(/\s+/).filter(Boolean)
    const sub = word.toLowerCase()

    if (sub === 'status') return show(await statusText($))
    if (sub === 'report') return show(value === 'json' || value === '--json' ? await reportJsonFor($) : await reportFor($))

    if (sub === 'now') {
      if (!canStart) return show(`/ctx-rem now needs an interactive terminal session; /compact here still uses ${settings.model}`)
      $.clock.after(0, () => {
        void requestCompaction($, 'now')
      })
      return show(`compacting with ${settings.model}…`)
    }

    if (sub === 'on' || sub === 'off') {
      settings = { ...settings, idle: sub === 'on' }
      await saveSettings($)
      if (settings.idle) await armIdle($)
      else {
        idleTimer?.cancel()
        idleTimer = undefined
      }
      return show(
        settings.idle
          ? `idle compaction on (after the prompt cache expires, at ≥${formatTokens(settings.idleMinTokens)} tokens)`
          : 'idle compaction off',
      )
    }

    if (sub === 'keep' || sub === 'min') {
      const n = parseTokens(value)
      const b = sub === 'keep' ? BOUNDS.keepTokens : BOUNDS.idleMinTokens
      if (n === undefined || n < b.min || n > b.max) {
        return show(`give a token count from ${formatTokens(b.min)} to ${formatTokens(b.max)}, like /ctx-rem ${sub} ${sub === 'keep' ? '20k' : '100k'}`)
      }
      settings = sub === 'keep' ? { ...settings, keepTokens: n } : { ...settings, idleMinTokens: n }
      await saveSettings($)
      return show(
        sub === 'keep'
          ? `keeps up to ~${formatTokens(n)} tokens of recent turns word for word`
          : `idle compaction at ≥${formatTokens(n)} tokens`,
      )
    }

    if (sub === 'model') {
      if (value === undefined || !isModelList(value)) {
        return show('name a model, or up to four to try in order, like /ctx-rem model haiku or /ctx-rem model haiku,sonnet')
      }
      settings = { ...settings, model: value }
      await saveSettings($)
      return show(`summaries are written by ${describeModels(value)}`)
    }

    if (sub === 'agents') {
      const v = value?.toLowerCase()
      if (v !== 'on' && v !== 'off') return show('/ctx-rem agents on|off')
      settings = { ...settings, agents: v === 'on' }
      await saveSettings($)
      return show(
        settings.agents
          ? `subagents' compactions use ${settings.model}`
          : "subagents' compactions left to Claude Code",
      )
    }

    if (sub === 'replace') {
      const v = value?.toLowerCase()
      if (v !== 'on' && v !== 'off') return show('/ctx-rem replace on|off')
      settings = { ...settings, replace: v === 'on' }
      await saveSettings($)
      return show(
        settings.replace
          ? `/compact and automatic compaction use ${settings.model}`
          : '/compact and automatic compaction left to Claude Code; /ctx-rem now and idle still use the cheap model',
      )
    }

    return show(HELP)
  })
}

// ------------------------------------------------------------------ helpers

const HELP = [
  'context-rem commands:',
  '  /ctx-rem            status: context size, prompt cache, settings',
  '  /ctx-rem report     what compactions cost and saved, this session and all sessions here',
  '  /ctx-rem report json   every stored compaction as JSON, for your own analysis',
  '  /ctx-rem now        compact now with the cheap model',
  '  /ctx-rem on|off     compact automatically once the prompt cache has expired',
  '  /ctx-rem keep 20k   recent turns kept word for word (tokens)',
  '  /ctx-rem min 100k   smallest context idle compaction acts on',
  '  /ctx-rem model haiku   model that writes summaries; haiku,sonnet tries sonnet if haiku fails',
  '  /ctx-rem replace on|off   use the cheap model for /compact and auto-compaction too',
  "  /ctx-rem agents on|off    use it for subagents' compactions too",
].join('\n')

const show = (text: string) => ({ text, isTextDisplayOnly: true as const })

/** The latest compaction of this loop: a subagent's by id, or the main conversation's. */
function latestFor(agentId: string | undefined): CompactionRecord | undefined {
  for (let i = records.length - 1; i >= 0; i--) if (records[i]!.agentId === agentId) return records[i]
  return undefined
}

/** A subagent's type or name, for the log line and the report. */
async function agentLabelOf($: EngineInterface, agentId: string): Promise<string | undefined> {
  try {
    const agent = (await $.agent.list()).find(a => a.id === agentId)
    return agent?.name ?? agent?.type
  } catch {
    return undefined
  }
}

/**
 * Lets Claude Code's own compaction run, records what its request measured
 * for the report, and notes the compaction for the idle timer.
 */
async function viaCore(
  $: EngineInterface,
  e: SessionCompactInput,
  next: (e: SessionCompactInput) => Promise<SessionCompactResult>,
): Promise<SessionCompactResult> {
  const agentId = e.agentId
  const [usage, model] = await Promise.all([$.session.usage(), $.session.model()])
  const result = await next(e)
  if (result.skip !== undefined || e.trigger === 'precompute') return result
  if (agentId === undefined) noteCompacted()
  records.push({
    at: await $.clock.now(),
    trigger: e.trigger === 'auto' ? 'auto' : 'manual',
    by: 'claude-code',
    before:
      agentId === undefined
        ? (usage.context.tokens ?? resumeTokens ?? estimateTokens(e.messages))
        : (agentSizes.get(agentId) ?? estimateTokens(e.messages)),
    mainModel: agentId === undefined ? model : (agentModels.get(agentId) ?? model),
    summarizer: NO_SPEND,
    requestsSince: 0,
    ...(result.usage !== undefined && { mainUsage: result.usage }),
    ...(agentId !== undefined && { agentId, agentLabel: await agentLabelOf($, agentId) }),
  })
  await saveReport($)
  return result
}

/** After any compaction: nothing to do while idle until the next turn. */
function noteCompacted(): void {
  activeSinceCompaction = false
  idleTimer?.cancel()
  idleTimer = undefined
}

type Made =
  | { ok: true; summary: string; model: string; spend: Spend }
  | { ok: false; reason: string }

/** Summarizes rows with the cheap model, one call per chunk plus a merge. */
async function summarize(
  $: EngineInterface,
  head: readonly SessionMessage[],
  focus: string | undefined,
  signal: AbortSignal,
  subagent = false,
): Promise<Made> {
  const chunks = chunkEntries(renderTranscript(head), CHUNK_CHARS)
  if (chunks.length === 0) return { ok: false, reason: 'nothing to summarize' }

  let mine: Spend = NO_SPEND
  let model = settings.model
  const tally = (r: { usage: Parameters<typeof addSpend>[2]; model?: string }) => {
    if (r.model) model = r.model
    mine = addSpend(mine, r.model ?? settings.model, r.usage)
    // Every call counts toward the session's spend, even if a later one fails.
    spend = addSpend(spend, r.model ?? settings.model, r.usage)
  }

  if (chunks.length === 1) {
    const r = await complete($, chunkPrompt(chunks[0]!, 1, 1, focus, subagent), FINAL_MAX_TOKENS, signal)
    if (!r.ok) return r
    tally(r)
    const summary = extractSummary(r.text)
    return summary === undefined
      ? { ok: false, reason: `${settings.model} returned no usable summary` }
      : { ok: true, summary, model: shortModel(model), spend: mine }
  }

  const parts = await Promise.all(
    chunks.map((chunk, i) => complete($, chunkPrompt(chunk, i + 1, chunks.length, focus, subagent), PART_MAX_TOKENS, signal)),
  )
  const partials: string[] = []
  for (const r of parts) {
    if (!r.ok) return r
    tally(r)
    const s = extractSummary(r.text)
    if (s === undefined) return { ok: false, reason: `${settings.model} returned no usable summary` }
    partials.push(s)
  }
  const merged = await complete($, mergePrompt(partials, focus), FINAL_MAX_TOKENS, signal)
  if (!merged.ok) return merged
  tally(merged)
  const summary = extractSummary(merged.text)
  return summary === undefined
    ? { ok: false, reason: `${settings.model} returned no usable merged summary` }
    : { ok: true, summary, model: shortModel(model), spend: mine }
}

/** Summarizes the rows after a prepared summary and merges the two: far fewer tokens than starting over. */
async function extend(
  $: EngineInterface,
  ready: Prepared,
  rest: readonly SessionMessage[],
  signal: AbortSignal,
  subagent: boolean,
): Promise<Made> {
  if (rest.length === 0) return { ok: true, summary: ready.summary, model: ready.model, spend: ready.spend }
  const later = await summarize($, rest, undefined, signal, subagent)
  if (!later.ok) return later
  const merged = await complete($, extendPrompt(ready.summary, later.summary), FINAL_MAX_TOKENS, signal)
  if (!merged.ok) return merged
  spend = addSpend(spend, merged.model ?? settings.model, merged.usage)
  const summary = extractSummary(merged.text)
  if (summary === undefined) return { ok: false, reason: `${settings.model} returned no usable merged summary` }
  const mergeSpend = addSpend(later.spend, merged.model ?? settings.model, merged.usage)
  return { ok: true, summary, model: later.model, spend: plusSpend(ready.spend, mergeSpend) }
}

type Completion =
  | { ok: true; text: string; usage: Parameters<typeof addSpend>[2]; model?: string }
  | { ok: false; reason: string }

/** One summarizer call, trying each configured model in turn until one answers. */
async function complete($: EngineInterface, prompt: string, maxTokens: number, signal: AbortSignal): Promise<Completion> {
  const failures: string[] = []
  for (const model of modelsOf(settings.model)) {
    if (signal.aborted) break
    try {
      const r = await $.model.complete(
        { model, system: SUMMARY_SYSTEM, prompt, maxTokens, timeoutMs: CALL_TIMEOUT_MS },
        { signal },
      )
      if (r.isAnswered) return { ok: true, text: r.text, usage: r.usage, model: r.model ?? model }
      failures.push(`${model}: ${describeFailure(r)}`)
    } catch (err) {
      failures.push(`${model}: refused (${errorText(err)})`)
    }
  }
  return { ok: false, reason: `no summary model answered (${failures.join('; ') || 'cancelled'})` }
}

function describeFailure(r: { reason: string; status?: number | null; error?: string }): string {
  if (r.reason === 'api-error') return `API error${r.status ? ` ${r.status}` : ''}${r.error ? `, ${r.error}` : ''}`
  return r.reason
}

/** Arms one timer for just after the prompt cache expires. */
async function armIdle($: EngineInterface): Promise<void> {
  idleTimer?.cancel()
  idleTimer = undefined
  if (!canStart || !settings.idle || !activeSinceCompaction) return
  const { promptCache } = await $.session.usage()
  const now = await $.clock.now()
  // Claude Code doesn't always report the cache, even when warm: assume the
  // longest TTL so a warm cache is never compacted early.
  const expiresAt = promptCache?.expiresAt ?? now + UNKNOWN_CACHE_TTL_MS
  const delay = Math.max(0, expiresAt - now) + IDLE_GRACE_MS
  idleTimer = $.clock.after(delay, () => {
    void onIdle($)
  })
}

async function onIdle($: EngineInterface): Promise<void> {
  idleTimer = undefined
  if (!settings.idle || !activeSinceCompaction) return
  const usage = await $.session.usage()
  const now = await $.clock.now()
  const expiresAt = usage.promptCache?.expiresAt
  if (expiresAt !== undefined && expiresAt > now) {
    // Something read the cache since the timer was set: wait for the new expiry.
    await armIdle($)
    return
  }
  if ((usage.context.tokens ?? 0) < settings.idleMinTokens) return
  const info = await $.session.info()
  if (info.state !== undefined && info.state.status !== 'idle') return
  await requestCompaction($, 'idle')
}

/** Asks the trigger plugin to start a compaction, which this plugin answers. */
async function requestCompaction($: EngineInterface, reason: Reason): Promise<void> {
  try {
    await $.command.run({ command: TRIGGER_COMMAND, args: `${MARKER}${reason}` })
  } catch (err) {
    $.ui.log(startFailureText(errorText(err), settings.model))
  }
}

async function saveSettings($: EngineInterface): Promise<void> {
  try {
    await $.store.set(SETTINGS_KEY, settings)
  } catch (err) {
    $.ui.log(`settings not saved (${errorText(err)}); they last for this session`)
  }
}

type Reports = Record<string, SessionTotals>

/** Files this conversation's totals under its session id, for the all-sessions line. */
async function saveReport($: EngineInterface): Promise<void> {
  try {
    sessionId ??= await $.session.id()
    const all = { ...((await $.store.get(REPORTS_KEY)) as Reports | undefined) }
    all[sessionId] = totalsOf(await $.clock.now(), records, spend)
    const kept = Object.entries(all)
      .sort(([, a], [, b]) => b.at - a.at)
      .slice(0, MAX_REPORTS)
    await $.store.set(REPORTS_KEY, Object.fromEntries(kept))
  } catch {
    // The report is a convenience: never let it get in the way.
  }
}

async function reportJsonFor($: EngineInterface): Promise<string> {
  const now = await $.clock.now()
  let all: Reports = {}
  try {
    all = { ...((await $.store.get(REPORTS_KEY)) as Reports | undefined) }
  } catch {
    all = {}
  }
  try {
    all[sessionId ?? (await $.session.id())] = totalsOf(now, records, spend)
  } catch {
    // no session id: report what is stored
  }
  return reportJson(Object.entries(all).sort(([, a], [, b]) => a.at - b.at))
}

async function reportFor($: EngineInterface): Promise<string> {
  const now = await $.clock.now()
  let lifetime: Parameters<typeof reportText>[0]['lifetime']
  try {
    const current = sessionId ?? (await $.session.id())
    const all = { ...((await $.store.get(REPORTS_KEY)) as Reports | undefined) }
    all[current] = totalsOf(now, records, spend)
    const list = Object.values(all).filter(r => r.compactions > 0 || (r.coreCompactions ?? 0) > 0)
    if (list.length > 0) {
      const sum = (f: (r: SessionTotals) => number) => list.reduce((n, r) => n + (f(r) || 0), 0)
      lifetime = {
        since: Math.min(...list.map(r => r.at)),
        sessions: list.length,
        compactions: sum(r => r.compactions),
        fewerRead: sum(r => r.fewerRead),
        mainRead: sum(r => r.mainRead),
        summarizerIn: sum(r => r.summarizerIn),
        summarizerOut: sum(r => r.summarizerOut),
        coreCompactions: sum(r => r.coreCompactions ?? 0),
        coreIn: sum(r => r.coreIn ?? 0),
        coreOut: sum(r => r.coreOut ?? 0),
      }
    }
  } catch {
    lifetime = undefined
  }
  return reportText({ now, records, spend, lifetime })
}

async function statusText($: EngineInterface): Promise<string> {
  const [usage, model, now] = await Promise.all([$.session.usage(), $.session.model(), $.clock.now()])
  const lines = ['status']
  const tokens = usage.context.tokens
  lines.push(
    `  Context: ${tokens === undefined ? 'no reply yet' : `${formatTokens(tokens)} tokens`} of ${formatTokens(usage.context.window)} (${model})`,
  )
  const pc = usage.promptCache
  if (pc === undefined) {
    lines.push('  Prompt cache: nothing cached yet')
  } else {
    if (pc.isWarm && pc.expiresAt !== undefined) {
      lines.push(`  Prompt cache: warm, expires in ${formatDuration(pc.expiresAt - now)} (${pc.ttl} TTL)`)
    } else {
      const since = pc.expiresAt !== undefined ? ` ${formatDuration(now - pc.expiresAt)} ago` : ''
      lines.push(`  Prompt cache: expired${since} (${pc.ttl} TTL)`)
    }
    const recache = pc.recacheTokens ?? tokens
    if (recache !== undefined) lines.push(`  A cold next turn re-caches ~${formatTokens(recache)} tokens`)
  }
  const idle = !canStart
    ? 'needs an interactive terminal session'
    : settings.idle
      ? `on, once the cache expires or on a cold resume, at ≥${formatTokens(settings.idleMinTokens)} tokens`
      : 'off'
  lines.push(
    `  Idle compaction: ${idle}`,
    `  Summaries: ${describeModels(settings.model)}, keeping ~${formatTokens(settings.keepTokens)} tokens of recent turns word for word`,
    `  /compact and auto-compaction: ${settings.replace ? `use ${settings.model}` : "Claude Code's own"}`,
    `  Subagents' compactions: ${settings.agents ? `use ${settings.model}` : "Claude Code's own"}`,
    `  This session: ${records.length} compaction${records.length === 1 ? '' : 's'} · /ctx-rem report for what they changed · /ctx-rem help for commands`,
  )
  return lines.join('\n')
}

const shortModel = (id: string) => id.replace(/^claude-/, '').replace(/-\d{8}$/, '')

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}
