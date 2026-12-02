import type { On, SessionMessage } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { PROBE, PROBE_OK, TRIGGER_COMMAND } from '../hooks/core'
import { PRESENTATION, SESSION, SUMMARY, conversation, usage } from './fixtures'

type World = {
  logs: string[]
  prompts: string[]
  triggers: string[]
  clock: ReturnType<typeof mock.clock>
  setUsage: (u: ReturnType<typeof usage>) => void
  setState: (s: 'idle' | 'busy') => void
  setModel: (answer: 'ok' | 'fail') => void
  setStepTokens: (n: number) => void
  setCoreUsage: (u: Record<string, number>) => void
  failModel: (model: string) => void
  models: string[]
}

/** The world beneath the plugin: clock, store, model, usage, and Claude Code's own compaction. */
function world(on: On): World {
  const w = { logs: [] as string[], prompts: [] as string[], triggers: [] as string[], models: [] as string[] }
  let current = usage({})
  let state: 'idle' | 'busy' = 'idle'
  let answer: 'ok' | 'fail' = 'ok'
  let stepTokens = 30_000
  let coreUsage: Record<string, number> | undefined
  const failing = new Set<string>()
  const clock = mock.clock(on, { now: 0 })
  mock.store(on)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('turn.complete', () => ({ text: '' }) as never)
  on('classic.SessionStart', () => ({}) as never)
  on('session.id', () => ({ value: 'session-1' }))
  on('agent.list', () => ({ value: [{ id: 'a1', description: 'find the auth refresh', type: 'Explore', status: 'running' }] }) as never)
  on('turn.step', async function* (_$, e) {
    return { turnId: e.turnId, index: e.index, answer: '', toolUses: [], usage: { ...zero, cache_read_input_tokens: stepTokens, model: 'claude-opus-5-5' } } as never
  })
  on('command.register', ($, e) => ({ value: { command: e.name } }) as never)
  on('ui.log', ($, e) => {
    w.logs.push(e.text)
    return { value: undefined }
  })
  on('session.usage', () => ({ value: current }))
  on('session.info', () => ({ value: { transcriptPath: '', state: { status: state } } }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('model.complete', ($, e) => {
    w.prompts.push(String(e.prompt))
    w.models.push(String(e.model))
    if (answer === 'fail' || failing.has(String(e.model))) {
      return { value: { isAnswered: false, reason: 'api-error', status: 529, error: 'overloaded', usage: zero } } as never
    }
    return {
      value: { isAnswered: true, text: SUMMARY, model: `claude-${String(e.model)}-5-5`, usage: { ...zero, input_tokens: 20_000, output_tokens: 300 } },
    } as never
  })
  on('command.run', { command: TRIGGER_COMMAND }, ($, e) => {
    w.triggers.push(e.args)
    return {}
  })
  // Claude Code's own compaction, beneath every plugin.
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'CORE', toolUses: [] }], ...(coreUsage && { usage: coreUsage }) }) as never)
  return {
    ...w,
    clock,
    setUsage: u => {
      current = u
    },
    setState: s => {
      state = s
    },
    setModel: a => {
      answer = a
    },
    setStepTokens: n => {
      stepTokens = n
    },
    setCoreUsage: u => {
      coreUsage = u
    },
    failModel: m => {
      failing.add(m)
    },
  }
}

const zero = { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 }

const run = ($: Engine, args: string) =>
  $.command.run({ command: 'ctx-rem', args, origin: { kind: 'composer' }, presentation: PRESENTATION } as never)

const compact = ($: Engine, trigger: 'manual' | 'auto' | 'plugin' | 'precompute', messages: SessionMessage[], more: Record<string, unknown> = {}) =>
  $.session.compact({ trigger, messages, ...more } as never)

/** One request, read to its end: the main conversation's, or a subagent's with `agent`. */
async function step($: Engine, index = 0, agent?: { id: string; model: string }) {
  const input = { turnId: 't', index, model: agent?.model ?? 'claude-opus-5-5', messageCount: 10, ...(agent && { agentId: agent.id }) }
  const stream = $.turn.step(input as never) as AsyncGenerator<unknown, unknown> & { result: Promise<unknown> }
  for await (const _ of stream) {
    // nothing to read: the beneath hook streams no chunks
  }
  return stream.result
}

const turnDone = ($: Engine, cacheRead = 0, cacheWrite = 0) =>
  $.turn.complete({
    answer: 'done',
    durationMs: 1_000,
    isAborted: false,
    turnId: `t${Math.random()}`,
    usage: { input_tokens: 500, output_tokens: 300, cache_read_input_tokens: cacheRead, cache_creation_input_tokens: cacheWrite, model: 'claude-opus-5-5' },
  } as never)

describe('compaction', () => {
  test('/compact: Haiku summary, recent turns and the person\u2019s messages kept word for word', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const rows = conversation(8)
    const result = await compact($, 'manual', rows)
    if (result.skip !== undefined) throw new Error(result.skip)

    const [summary, ...tail] = result.messages
    expect(summary?.role).toBe('user')
    expect(summary?.text).toContain('Fix the failing tests one at a time')
    expect(summary?.text).toContain('<message>turn 0: please fix failing test number 0</message>')
    expect(summary?.text).toContain('context-rem plugin')
    expect(tail.length).toBeGreaterThan(0)
    expect(tail.map(m => m.text)).toEqual(rows.slice(rows.length - tail.length).map(m => m.text))
    expect(tail[0]?.role).toBe('user')
    expect(w.prompts.length).toBe(1)
    expect(w.prompts[0]).not.toContain('test output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\ntest output line\n')
    expect(w.logs.some(l => l.startsWith('compacted:'))).toBe(true)
  })

  test('/compact falls back to Claude Code\u2019s own when the cheap model fails', async ($, on) => {
    const w = world(on)
    w.setModel('fail')
    await $.session.start(SESSION)
    const result = await compact($, 'manual', conversation(8))
    expect(result.messages?.[0]?.text).toBe('CORE')
    expect(w.logs.some(l => l.includes('Claude Code compacts with its own model instead'))).toBe(true)
  })

  test('our own requests never fall back to the main model', async ($, on) => {
    const w = world(on)
    w.setModel('fail')
    await $.session.start(SESSION)
    const result = await compact($, 'plugin', conversation(8), { instructions: 'context-rem:idle' })
    expect(result.skip).toStartWith('context-rem: no summary model answered (haiku: API error 529')
  })

  test('the probe is declined without a model call', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const result = await compact($, 'plugin', conversation(8), { instructions: PROBE })
    expect(result).toEqual({ skip: PROBE_OK })
    expect(w.prompts).toEqual([])
  })

  test('automatic compaction uses the cheap model', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const auto = await compact($, 'auto', conversation(8))
    expect(auto.messages?.[0]?.text).toContain('context-rem plugin')
    expect(w.prompts.length).toBe(1)
  })

  test('a summary prepared ahead is extended when the compaction runs, not redone', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const pre = await compact($, 'precompute', conversation(6))
    expect(pre.messages?.[0]?.text).toContain('context-rem plugin')
    expect(w.logs.some(l => l.startsWith('summary prepared ahead of the coming compaction'))).toBe(true)
    // Two more turns arrive before the compaction itself.
    const later = await compact($, 'auto', conversation(8))
    expect(later.messages?.[0]?.text).toContain('context-rem plugin')
    expect(w.prompts.length).toBe(3)
    expect(w.prompts[1]).not.toContain('turn 0: please fix failing test number 0')
    expect(w.prompts[2]).toContain('<partial-summaries>')
    expect(w.logs.some(l => l.startsWith('compacted (summary prepared ahead):'))).toBe(true)
  })

  test('a summary prepared ahead is reused as it is when nothing older changed', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    await compact($, 'precompute', conversation(6))
    await compact($, 'auto', conversation(6))
    expect(w.prompts.length).toBe(1)
  })

  test('a summary prepared ahead is dropped when the conversation changed under it', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    await compact($, 'precompute', conversation(6))
    const changed = conversation(6).map((r, i) => (i === 0 ? { ...r, text: 'a different first request' } : r))
    await compact($, 'auto', changed)
    expect(w.prompts.length).toBe(2)
    expect(w.prompts[1]).toContain('a different first request')
  })

  test('a subagent\u2019s compaction is summarized too, with its task kept', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const rows: SessionMessage[] = [
      { role: 'user', text: 'Find where the auth token is refreshed and report the file and line.', toolUses: [] },
      ...conversation(8).slice(1),
    ]
    const result = await compact($, 'auto', rows, { agentId: 'a1' })
    expect(result.messages?.[0]?.text).toContain('context-rem plugin')
    expect(result.messages?.[0]?.text).toContain('<message>Find where the auth token is refreshed and report the file and line.</message>')
    expect(w.prompts[0]).toContain("This is a subagent's transcript")
    expect(w.logs.some(l => l.startsWith('compacted a subagent (Explore):'))).toBe(true)
  })

  test('/ctx-rem agents off leaves subagents\u2019 compactions to Claude Code', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    expect((await run($, 'agents off')).text).toContain("left to Claude Code")
    const result = await compact($, 'auto', conversation(8), { agentId: 'a1' })
    expect(result.messages?.[0]?.text).toBe('CORE')
    expect(w.prompts).toEqual([])
  })

  test('/compact with a focus passes it to the summarizer', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    await compact($, 'manual', conversation(8), { instructions: 'keep the auth decisions' })
    expect(w.prompts[0]).toContain('keep the auth decisions')
  })

  test('a long history is summarized in parts and merged', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const rows: SessionMessage[] = []
    for (let i = 0; i < 60; i++) {
      rows.push({ role: 'user', text: `request ${i}: ${'detail '.repeat(1_000)}`, toolUses: [] }, { role: 'assistant', text: `answer ${i}: ${'reason '.repeat(700)}`, toolUses: [] })
    }
    const result = await compact($, 'manual', rows)
    expect(result.messages?.[0]?.text).toContain('context-rem plugin')
    expect(w.prompts.length).toBeGreaterThan(2)
    expect(w.prompts.at(-1)).toContain('<partial-summaries>')
  })

  test('/ctx-rem replace off leaves /compact to Claude Code but still answers its own requests', async ($, on) => {
    world(on)
    await $.session.start(SESSION)
    await run($, 'replace off')
    expect((await compact($, 'manual', conversation(8))).messages?.[0]?.text).toBe('CORE')
    expect((await compact($, 'plugin', conversation(8), { instructions: 'context-rem:now' })).messages?.[0]?.text).toContain('context-rem plugin')
  })
})

describe('idle', () => {
  test('asks for a compaction just after the cache expires, once', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000 }))
    await $.session.start(SESSION)
    await turnDone($)
    await w.clock.advance(300_000 + 14_000)
    expect(w.triggers).toEqual([])
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000, isWarm: false }))
    await w.clock.advance(2_000)
    expect(w.triggers).toEqual(['context-rem:idle'])
    await w.clock.advance(3_600_000)
    expect(w.triggers).toEqual(['context-rem:idle'])
  })

  test('assumes a 1h cache when Claude Code reports none', async ($, on) => {
    const w = world(on)
    w.setUsage({ ...usage({ tokens: 150_000 }), promptCache: undefined })
    await $.session.start(SESSION)
    await turnDone($)
    await w.clock.advance(3_600_000 + 14_000)
    expect(w.triggers).toEqual([])
    await w.clock.advance(2_000)
    expect(w.triggers).toEqual(['context-rem:idle'])
  })

  test('waits for the new expiry when the cache was used again', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000 }))
    await $.session.start(SESSION)
    await turnDone($)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 900_000 }))
    await w.clock.advance(316_000)
    expect(w.triggers).toEqual([])
    w.setUsage(usage({ tokens: 150_000, expiresAt: 900_000, isWarm: false }))
    await w.clock.advance(600_000)
    expect(w.triggers).toEqual(['context-rem:idle'])
  })

  test('does nothing below the threshold, while busy, or when turned off', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 50_000, expiresAt: 300_000 }))
    await $.session.start(SESSION)
    await turnDone($)
    await w.clock.advance(400_000)
    expect(w.triggers).toEqual([])

    w.setUsage(usage({ tokens: 150_000, expiresAt: 800_000 }))
    w.setState('busy')
    await turnDone($)
    await w.clock.advance(500_000)
    expect(w.triggers).toEqual([])

    w.setState('idle')
    await run($, 'off')
    w.setUsage(usage({ tokens: 150_000, expiresAt: 1_400_000 }))
    await turnDone($)
    await w.clock.advance(700_000)
    expect(w.triggers).toEqual([])
  })

  test('a subagent\u2019s compaction does not stand the main conversation\u2019s idle timer down', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000 }))
    await $.session.start(SESSION)
    await turnDone($)
    await compact($, 'auto', conversation(8), { agentId: 'a1' })
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000, isWarm: false }))
    await w.clock.advance(316_000)
    expect(w.triggers).toEqual(['context-rem:idle'])
  })

  test('a compaction since the last turn stands it down', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000 }))
    await $.session.start(SESSION)
    await turnDone($)
    await compact($, 'manual', conversation(8))
    await w.clock.advance(400_000)
    expect(w.triggers).toEqual([])
  })
})

describe('resume', () => {
  test('a session resumed with its cache expired is compacted before the first turn', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    await $.classic.SessionStart({ source: 'resume', prompt_cache_likely_expired: true, context_tokens: 180_000, seconds_since_last_response: 5_400 } as never)
    await w.clock.settle()
    expect(w.triggers).toEqual(['context-rem:idle'])
  })

  test('a warm or small resume is left alone', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    await $.classic.SessionStart({ source: 'resume', prompt_cache_likely_expired: false, context_tokens: 180_000, seconds_since_last_response: 60 } as never)
    await $.classic.SessionStart({ source: 'resume', prompt_cache_likely_expired: true, context_tokens: 30_000, seconds_since_last_response: 5_400 } as never)
    await $.classic.SessionStart({ source: 'startup' } as never)
    await w.clock.settle()
    expect(w.triggers).toEqual([])
  })
})

describe('report', () => {
  test('idle: requests since and fewer tokens read, measured from the requests after', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 0, isWarm: false }))
    await $.session.start(SESSION)
    await compact($, 'plugin', conversation(8), { instructions: 'context-rem:idle' })
    expect((await run($, 'report')).text).toContain('measured after your next message')
    w.setStepTokens(30_000)
    for (let i = 0; i < 14; i++) await step($, i)
    await turnDone($)
    const text = (await run($, 'report')).text ?? ''
    expect(text).toContain('idle · ')
    expect(text).toContain('context 150k → 30k tokens')
    expect(text).toContain('14 requests since, 120k fewer each: ≈1.7M fewer tokens read')
    expect(text).toContain('Summarizer (haiku-5-5): 1 call · 20k tokens in · 300 out')
    expect(text).toContain('All sessions here since')
    expect(text).not.toContain('$')
  })

  test('/compact: the summary the session model would have written', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 600_000, isWarm: true }))
    await $.session.start(SESSION)
    await compact($, 'manual', conversation(8))
    const text = (await run($, 'report')).text ?? ''
    expect(text).toContain('/compact · ')
    expect(text).toContain('summary by haiku-5-5 instead of opus-5-5, which would have read ~150k')
  })

  test('subagents\u2019 requests are not counted', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 0, isWarm: false }))
    await $.session.start(SESSION)
    await compact($, 'plugin', conversation(8), { instructions: 'context-rem:idle' })
    const sub = $.turn.step({ turnId: 's', index: 0, model: 'claude-haiku-5-5', messageCount: 3, agentId: 'a1' } as never) as AsyncGenerator<unknown, unknown>
    for await (const _ of sub) {
      // drain
    }
    expect((await run($, 'report')).text).toContain('measured after your next message')
  })

  test('a subagent\u2019s compaction: its own model and sizes, measured from its requests', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    w.setStepTokens(180_000)
    await step($, 0, { id: 'a1', model: 'claude-sonnet-5-5' })
    await compact($, 'auto', conversation(8), { agentId: 'a1' })
    w.setStepTokens(25_000)
    await step($, 1, { id: 'a1', model: 'claude-sonnet-5-5' })
    const text = (await run($, 'report')).text ?? ''
    expect(text).toContain('subagent (Explore) · auto · ')
    expect(text).toContain('context 180k → 25k tokens')
    expect(text).toContain('summary by haiku-5-5 instead of sonnet-5-5, which would have read ~180k')
  })

  test('a gateway\u2019s provider prefix is left out of model names', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    w.setStepTokens(180_000)
    await step($, 0, { id: 'a1', model: 'anthropic/claude-opus-5-5' })
    await compact($, 'auto', conversation(8), { agentId: 'a1' })
    expect((await run($, 'report')).text).toContain('instead of opus-5-5,')
  })

  test('Claude Code\u2019s own compaction is recorded with its measured tokens, and exported as JSON', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 600_000, isWarm: true }))
    w.setCoreUsage({ input_tokens: 2_000, output_tokens: 6_100, cache_read_input_tokens: 148_000, cache_creation_input_tokens: 0 })
    await $.session.start(SESSION)
    await run($, 'replace off')
    await compact($, 'manual', conversation(8))
    await run($, 'replace on')
    await compact($, 'manual', conversation(8))
    const text = (await run($, 'report')).text ?? ''
    expect(text).toContain('by Claude Code (opus-5-5): read 150k, wrote 6.1k (measured)')
    expect(text).toContain("Claude Code's own compactions, measured: 1 · read 150k, wrote 6.1k")
    const data = JSON.parse((await run($, 'report json')).text ?? '{}')
    const compactions = data.sessions.at(-1).compactions
    expect(compactions.map((c: { by: string }) => c.by)).toEqual(['claude-code', 'context-rem'])
    expect(compactions[0].claudeCode).toEqual({ input: 150_000, output: 6_100 })
    expect(compactions[1].summarizer).toEqual({ model: 'haiku-5-5', calls: 1, input: 20_000, output: 300 })
  })

  test('with nothing compacted it says so', async ($, on) => {
    world(on)
    await $.session.start(SESSION)
    expect((await run($, 'report')).text).toContain('No compactions yet.')
  })
})

describe('outside an interactive terminal', () => {
  test('no idle timer and no /ctx-rem now, but /compact still uses the cheap model', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 150_000, expiresAt: 300_000 }))
    await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
    await turnDone($)
    await w.clock.advance(400_000)
    expect(w.triggers).toEqual([])
    expect((await run($, 'now')).text).toContain('needs an interactive terminal session')
    expect((await compact($, 'manual', conversation(8))).messages?.[0]?.text).toContain('context-rem plugin')
  })
})

describe('/ctx-rem', () => {
  test('status shows the cache, the re-cache cost and the settings', async ($, on) => {
    const w = world(on)
    w.setUsage(usage({ tokens: 182_000, expiresAt: 0, isWarm: false }))
    await $.session.start(SESSION)
    await w.clock.advance(180_000)
    const { text } = await run($, '')
    expect(text).toContain('Context: 182k tokens of 1M (claude-opus-5-5)')
    expect(text).toContain('Prompt cache: expired 3m ago (5m TTL)')
    expect(text).toContain('A cold next turn re-caches ~182k tokens')
    expect(text).toContain('Idle compaction: on')
  })

  test('now asks the trigger plugin for a compaction', async ($, on) => {
    const w = world(on)
    await $.session.start(SESSION)
    const { text } = await run($, 'now')
    expect(text).toContain('compacting with haiku')
    await w.clock.settle()
    expect(w.triggers).toEqual(['context-rem:now'])
  })

  test('model haiku,sonnet: sonnet writes the summary when haiku fails', async ($, on) => {
    const w = world(on)
    w.failModel('haiku')
    await $.session.start(SESSION)
    expect((await run($, 'model haiku,sonnet')).text).toContain('written by haiku, then sonnet')
    const result = await compact($, 'manual', conversation(8))
    expect(result.messages?.[0]?.text).toContain('written by sonnet-5-5')
    expect(w.models).toEqual(['haiku', 'sonnet'])
    expect((await run($, 'model haiku,,sonnet')).text).toContain('up to four to try in order')
  })

  test('settings change, are checked, and persist', async ($, on) => {
    world(on)
    await $.session.start(SESSION)
    expect((await run($, 'keep 15k')).text).toContain('~15k tokens')
    expect((await run($, 'keep 500k')).text).toContain('give a token count')
    expect((await run($, 'min 120k')).text).toContain('≥120k')
    expect((await run($, 'model sonnet')).text).toContain('written by sonnet')
    const status = (await run($, 'status')).text ?? ''
    expect(status).toContain('Summaries: sonnet, keeping ~15k tokens')
    expect(status).toContain('at ≥120k tokens')
    expect((await run($, 'help')).text).toContain('/ctx-rem now')
  })
})
