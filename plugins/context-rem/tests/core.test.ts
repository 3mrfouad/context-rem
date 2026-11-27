import type { SessionMessage, ToolUseSummary } from 'claude-code'
import { describe, expect, test } from 'claude-code/testing'

import {
  CHUNK_CHARS,
  DEFAULTS,
  PROBE,
  SUMMARY_PREFIX,
  carriedMessages,
  chunkEntries,
  chunkPrompt,
  clip,
  earlierUserMessages,
  extractSummary,
  normalizeSettings,
  parseTokens,
  planCompaction,
  reasonOf,
  renderTranscript,
  startFailureText,
  describeModels,
  isModelList,
  statePackOf,
  effectOf,
  summaryRowText,
  typedText,
} from '../hooks/core'
import { assistant, call, conversation, results, user } from './fixtures'

describe('planCompaction', () => {
  test('keeps recent rows within the budget and starts them at a user row', () => {
    const rows = conversation(8)
    const plan = planCompaction(rows, 20_000)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.tailTokens).toBeLessThanOrEqual(20_000)
    expect(plan.tail[0]?.role).toBe('user')
    expect(plan.tail[0]?.toolResults ?? []).toEqual([])
    expect(plan.head.length + plan.tail.length).toBe(rows.length)
  })

  test('never separates a tool result from its call', () => {
    const rows = conversation(8)
    for (const keep of [0, 1_000, 5_000, 9_000, 20_000, 40_000]) {
      const plan = planCompaction(rows, keep)
      if (!plan.ok) continue
      const calls = new Set(plan.tail.flatMap(r => r.toolUses.map(u => u.tool_use_id)))
      for (const r of plan.tail) for (const res of r.toolResults ?? []) expect(calls.has(res.tool_use_id)).toBe(true)
    }
  })

  test('keeps a call that is still waiting for its result, even past the budget', () => {
    const rows = [...conversation(6), user('one more thing'), assistant('running it', [call('pending', 'Bash', { command: 'make' })])]
    const plan = planCompaction(rows, 0)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.tail.at(-1)?.toolUses[0]?.tool_use_id).toBe('pending')
    expect(plan.tail[0]?.text).toBe('one more thing')
  })

  test('with a budget of 0 and nothing running, it summarizes everything', () => {
    const plan = planCompaction(conversation(6), 0)
    if (!plan.ok) throw new Error(plan.reason)
    expect(plan.tail).toEqual([])
  })

  test('declines when there is too little to summarize', () => {
    const plan = planCompaction([user('hi'), assistant('hello')], 0)
    expect(plan.ok).toBe(false)
  })
})

describe('renderTranscript', () => {
  test('drops file contents, shortens long output, keeps the essentials', () => {
    const rows: SessionMessage[] = [
      user('Fix the login bug in src/auth.ts'),
      assistant('Reading it.', [call('r1', 'Read', { file_path: '/w/src/auth.ts' }), call('b1', 'Bash', { command: 'npm test' })]),
      results(['r1', 'export const SECRET_FILE_CONTENT = 1\n'.repeat(400)], ['b1', `PASS\n${'x'.repeat(10_000)}\nFAIL auth.test.ts`]),
      assistant('Done.', [call('t1', 'TodoWrite', { todos: [{ content: 'fix refresh', status: 'completed' }, { content: 'add test', status: 'pending' }] })]),
    ]
    const text = renderTranscript(rows).join('\n\n')
    expect(text).toContain('Fix the login bug in src/auth.ts')
    expect(text).toContain('Read /w/src/auth.ts')
    expect(text).not.toContain('SECRET_FILE_CONTENT')
    expect(text).toContain('Bash: npm test')
    expect(text).toContain('FAIL auth.test.ts')
    expect(text.length).toBeLessThan(4_000)
    expect(text).toContain('[x] fix refresh')
    expect(text).toContain('[ ] add test')
  })

  test('removes harness reminders', () => {
    const text = renderTranscript([user('do it<system-reminder>internal note</system-reminder>')]).join('')
    expect(text).toContain('do it')
    expect(text).not.toContain('internal note')
  })
})

describe('chunkEntries', () => {
  test('keeps every chunk under the limit, in order', () => {
    const entries = Array.from({ length: 50 }, (_, i) => `entry ${i} ${'y'.repeat(9_000)}`)
    const chunks = chunkEntries(entries, CHUNK_CHARS)
    expect(chunks.length).toBeGreaterThan(1)
    for (const c of chunks) expect(c.length).toBeLessThanOrEqual(CHUNK_CHARS)
    expect(chunks[0]).toContain('entry 0 ')
    expect(chunks.at(-1)).toContain('entry 49 ')
  })
})

describe('the person\u2019s own messages', () => {
  test('keeps typed text and slash-command arguments, skips harness rows', () => {
    expect(typedText('please use pnpm, not npm')).toBe('please use pnpm, not npm')
    expect(typedText('<command-name>/review</command-name><command-args>focus on auth</command-args>')).toBe('/review focus on auth')
    expect(typedText('<command-name>/clear</command-name><command-args></command-args>')).toBeUndefined()
    expect(typedText('<local-command-stdout>ok</local-command-stdout>')).toBeUndefined()
    expect(typedText('[Request interrupted by user]')).toBeUndefined()
    expect(typedText('<bash-input>git status</bash-input>')).toBe('! git status')
    expect(typedText(`${SUMMARY_PREFIX}. old summary`)).toBeUndefined()
  })

  test('survive a second compaction word for word', () => {
    const first = earlierUserMessages([user('never touch db/migrations'), assistant('ok'), user('use </message> literally')])
    const row = user(summaryRowText({ summary: 'S'.repeat(100), model: 'haiku-5-5', ...first }))
    expect(carriedMessages(row)).toEqual(['never touch db/migrations', 'use </message> literally'])
    const second = earlierUserMessages([row, user('now ship it')])
    expect(second.messages).toEqual(['never touch db/migrations', 'use </message> literally', 'now ship it'])
  })

  test('over budget: keeps the first two and the newest, says how many were left out', () => {
    const rows = Array.from({ length: 40 }, (_, i) => user(`message ${i} ${'z'.repeat(2_000)}`))
    const kept = earlierUserMessages(rows)
    expect(kept.omitted).toBeGreaterThan(0)
    expect(kept.messages[0]).toStartWith('message 0 ')
    expect(kept.messages[1]).toStartWith('message 1 ')
    expect(kept.messages.at(-1)).toStartWith('message 39 ')
    expect(kept.messages.length + kept.omitted).toBe(40)
    expect(summaryRowText({ summary: 'S'.repeat(100), model: 'm', ...kept })).toContain(`<omitted count="${kept.omitted}"/>`)
  })
})

describe('small parts', () => {
  test('clip never splits a surrogate pair', () => {
    const s = '😀'.repeat(500)
    const out = clip(s, 101)
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out)).toBe(false)
    expect(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(out)).toBe(false)
  })

  test('extractSummary takes the last block and refuses near-empty replies', () => {
    expect(extractSummary(`<summary>draft</summary> then <summary>${'final '.repeat(20)}</summary>`)).toStartWith('final')
    expect(extractSummary('<summary>too short</summary>')).toBeUndefined()
  })

  test('reasonOf knows the trigger plugin\u2019s requests', () => {
    expect(reasonOf('context-rem:idle')).toBe('idle')
    expect(reasonOf('context-rem:now')).toBe('now')
    expect(reasonOf(PROBE)).toBe('probe')
    expect(reasonOf('focus on the auth bug')).toBeUndefined()
    expect(reasonOf(undefined)).toBeUndefined()
  })

  test('effects: idle counts fewer tokens read; the others, the main model\u2019s summary', () => {
    const summarizer = { calls: 1, input: 20_000, output: 300, model: 'claude-haiku-5-5' }
    const base = { at: 0, before: 150_000, mainModel: 'claude-opus-5-5', summarizer, requestsSince: 14 }
    expect(effectOf({ ...base, trigger: 'idle' })).toEqual({ reduction: undefined, fewerRead: 0, mainRead: 0 })
    expect(effectOf({ ...base, trigger: 'idle', after: 30_000 })).toEqual({ reduction: 120_000, fewerRead: 1_680_000, mainRead: 0 })
    expect(effectOf({ ...base, trigger: 'manual', after: 30_000 })).toEqual({ reduction: 120_000, fewerRead: 0, mainRead: 150_000 })
    expect(effectOf({ ...base, trigger: 'idle', after: 200_000 }).fewerRead).toBe(0)
  })

  test('the state pack: changed files, the to-do list as last written, the last error', () => {
    const rows: SessionMessage[] = [
      user('fix login'),
      assistant('', [
        call('e1', 'Edit', { file_path: 'src/a.ts', old_string: 'x', new_string: 'y' }),
        call('w1', 'Write', { file_path: 'src/b.ts', content: 'z' }),
        call('w2', 'Write', { file_path: 'src/c.ts', content: 'z' }),
        call('t1', 'TaskCreate', { subject: 'fix refresh' }),
        call('t2', 'TaskCreate', { subject: 'add a test' }),
      ]),
      results(['e1', 'ok'], ['w1', 'ok'], ['t1', 'Task #1 created successfully'], ['t2', 'Task #2 created successfully']),
      { role: 'user', text: '', toolUses: [], toolResults: [{ tool_use_id: 'w2', text: 'permission denied', isError: true }] },
      assistant('', [call('e2', 'Edit', { file_path: 'src/a.ts', old_string: 'y', new_string: 'w' }), call('u1', 'TaskUpdate', { taskId: '1', status: 'completed' })]),
      results(['e2', 'ok'], ['u1', 'Updated task #1 status']),
    ]
    const pack = statePackOf(rows)
    expect(pack.files).toEqual(['src/b.ts', 'src/a.ts'])
    expect(pack.todos).toEqual(['[x] fix refresh', '[ ] add a test'])
    expect(pack.lastError).toStartWith('Write src/c.ts')
    expect(pack.lastError).toContain('permission denied')
    const text = summaryRowText({ summary: 'S'.repeat(100), model: 'm', state: pack, messages: [], omitted: 0, omittedAt: 0 })
    expect(text).toContain('<state>\nFiles changed in the summarized portion, oldest first:\n- src/b.ts\n- src/a.ts')
    expect(text).toContain('To-do list as last written:\n[x] fix refresh\n[ ] add a test')
    expect(summaryRowText({ summary: 'S'.repeat(100), model: 'm', state: statePackOf([user('hi')]), messages: [], omitted: 0, omittedAt: 0 })).not.toContain('<state>')
  })

  test('a refused trigger command names the managed setting to add', () => {
    const managed = startFailureText("context-rem: $.command.run: an organization's mod can't call a tool or command a person's mod registered", 'haiku')
    expect(managed).toContain('List context-rem-trigger@context-rem in managed appendPlugins too')
    expect(startFailureText('unknown command', 'haiku')).toContain('Is the context-rem-trigger plugin enabled?')
  })

  test('a subagent\u2019s transcript gets a note about its task', () => {
    expect(chunkPrompt('x', 1, 1, undefined, true)).toContain("This is a subagent's transcript")
    expect(chunkPrompt('x', 1, 1)).not.toContain('subagent')
    expect(normalizeSettings({ agents: false }).agents).toBe(false)
    expect(normalizeSettings({}).agents).toBe(true)
  })

  test('a model list is checked and described', () => {
    expect(isModelList('haiku')).toBe(true)
    expect(isModelList('haiku,sonnet')).toBe(true)
    expect(isModelList('haiku,,sonnet')).toBe(false)
    expect(isModelList('a,b,c,d,e')).toBe(false)
    expect(describeModels('haiku, sonnet')).toBe('haiku, then sonnet')
    expect(normalizeSettings({ model: 'haiku,sonnet' }).model).toBe('haiku,sonnet')
  })

  test('settings are filled and clamped', () => {
    expect(normalizeSettings(undefined)).toEqual(DEFAULTS)
    expect(normalizeSettings({ keepTokens: 10_000_000, idleMinTokens: 5, model: 'bad name!' })).toEqual({
      ...DEFAULTS,
      keepTokens: 100_000,
      idleMinTokens: 20_000,
    })
    expect(parseTokens('20k')).toBe(20_000)
    expect(parseTokens('1.5m')).toBe(1_500_000)
    expect(parseTokens('lots')).toBeUndefined()
  })
})

// Keep the fixture helpers type-checked from here too.
export const _unused: ToolUseSummary | undefined = undefined
