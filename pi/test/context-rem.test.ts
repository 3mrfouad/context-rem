// Tests for the Pi extension, run with Node's own test runner: node --test pi/test/
// A stand-in for Pi records the handlers the extension registers and answers
// its calls, so the tests drive the same handlers Pi would.

import assert from 'node:assert/strict'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { test } from 'node:test'

import contextRem, { toRows } from '../context-rem.ts'

const SUMMARY = `<summary>\n## Goal and requests\n- Fix the login bug in src/auth.ts without touching db/migrations.\n## Work done and current state\n- Edited the refresh path; tests pass.\n</summary>`

type Handler = (event: unknown, ctx: unknown) => unknown

function harness(opts: { configured?: string[]; failAll?: boolean } = {}) {
  const handlers = new Map<string, Handler[]>()
  const commands = new Map<string, (args: string, ctx: unknown) => Promise<void>>()
  const pi = {
    on: (name: string, h: Handler) => {
      handlers.set(name, [...(handlers.get(name) ?? []), h])
      return () => {}
    },
    registerCommand: (name: string, o: { handler: (args: string, ctx: unknown) => Promise<void> }) => {
      commands.set(name, o.handler)
    },
  }
  const notes: string[] = []
  const calls: Array<{ model: string; prompt: string }> = []
  const compacts: unknown[] = []
  const configured = new Set(opts.configured ?? ['anthropic/claude-haiku-5-5', 'anthropic/claude-sonnet-5-5'])
  const ctx = {
    ui: { notify: (text: string) => notes.push(text) },
    isIdle: () => true,
    getContextUsage: () => ({ tokens: 150_000, contextWindow: 1_000_000, percent: 15 }),
    compact: (o: unknown) => compacts.push(o),
    modelRegistry: {
      find: (provider: string, id: string) => (configured.has(`${provider}/${id}`) ? { provider, id } : undefined),
      complete: async (model: { id: string }, context: { messages: Array<{ content: Array<{ text: string }> }> }) => {
        calls.push({ model: model.id, prompt: context.messages[0]?.content[0]?.text ?? '' })
        if (opts.failAll) return { content: [], stopReason: 'error', errorMessage: 'overloaded', usage: {} }
        return {
          content: [{ type: 'text', text: SUMMARY }],
          stopReason: 'stop',
          usage: { input: 20_000, output: 300, cacheRead: 0, cacheWrite: 0, totalTokens: 20_300, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 } },
        }
      },
    },
  }
  const settingsFile = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ctx-rem-')), 'settings.json')
  contextRem(pi as never, { settingsFile })
  const fire = async (name: string, event: unknown) => {
    let result: unknown
    for (const h of handlers.get(name) ?? []) result = await h(event, ctx)
    return result
  }
  const run = (args: string) => commands.get('ctx-rem')?.(args, ctx)
  return { fire, run, notes, calls, compacts }
}

const messages = [
  { role: 'user', content: 'fix the login bug, and never touch db/migrations', timestamp: 1 },
  {
    role: 'assistant',
    content: [
      { type: 'text', text: 'Editing the refresh path.' },
      { type: 'toolCall', id: 'c1', name: 'edit', arguments: { path: 'src/auth.ts', edits: [{ oldText: 'a', newText: 'b' }] } },
    ],
  },
  { role: 'toolResult', toolCallId: 'c1', toolName: 'edit', content: [{ type: 'text', text: 'ok' }], isError: false, timestamp: 2 },
]

const event = (over: Record<string, unknown> = {}) => ({
  type: 'session_before_compact',
  preparation: { firstKeptEntryId: 'e9', messagesToSummarize: messages, turnPrefixMessages: [], isSplitTurn: false, tokensBefore: 180_000, ...over },
  branchEntries: [],
  reason: 'manual',
  willRetry: false,
  signal: new AbortController().signal,
})

test('Pi messages become rows with Claude Code-style tool names', () => {
  const rows = toRows(messages)
  assert.equal(rows[1]?.toolUses[0]?.tool, 'Edit')
  assert.equal(rows[1]?.toolUses[0]?.input.file_path, 'src/auth.ts')
  assert.equal(rows[2]?.toolResults?.[0]?.tool_use_id, 'c1')
})

test('/compact gets a summary from Haiku, with the state pack and the messages as typed', async () => {
  const h = harness()
  const result = (await h.fire('session_before_compact', event())) as { compaction: { summary: string; firstKeptEntryId: string; usage: { input: number } } }
  assert.equal(h.calls.length, 1)
  assert.equal(h.calls[0]?.model, 'claude-haiku-5-5')
  assert.equal(result.compaction.firstKeptEntryId, 'e9')
  assert.match(result.compaction.summary, /Fix the login bug/)
  assert.match(result.compaction.summary, /<state>\nFiles changed in the summarized portion, oldest first:\n- src\/auth\.ts/)
  assert.match(result.compaction.summary, /<message>fix the login bug, and never touch db\/migrations<\/message>/)
  assert.equal(result.compaction.usage.input, 20_000)
  await h.run('report')
  assert.match(h.notes.at(-1) ?? '', /manual · context ~180k · summary by haiku-5-5 in 1 call/)
})

test('a previous summary is merged, and its messages carried forward', async () => {
  const h = harness()
  const first = (await h.fire('session_before_compact', event())) as { compaction: { summary: string } }
  const second = (await h.fire('session_before_compact', event({ previousSummary: first.compaction.summary, messagesToSummarize: [{ role: 'user', content: 'now ship it', timestamp: 3 }] }))) as {
    compaction: { summary: string }
  }
  assert.equal(h.calls.length, 3)
  assert.match(h.calls[2]?.prompt ?? '', /<partial-summaries>/)
  assert.match(second.compaction.summary, /<message>fix the login bug, and never touch db\/migrations<\/message>\n<message>now ship it<\/message>/)
})

test('a list of models: the next one answers when the first is not configured', async () => {
  const h = harness({ configured: ['anthropic/claude-sonnet-5-5'] })
  await h.run('model anthropic/claude-haiku-5-5,anthropic/claude-sonnet-5-5')
  await h.fire('session_before_compact', event())
  assert.deepEqual(
    h.calls.map(c => c.model),
    ['claude-sonnet-5-5'],
  )
})

test('when no model answers, /compact is left to Pi but an idle compaction is cancelled', async () => {
  const h = harness({ failAll: true })
  assert.equal(await h.fire('session_before_compact', event()), undefined)
  assert.deepEqual(await h.fire('session_before_compact', { ...event(), customInstructions: 'context-rem:idle' }), { cancel: true })
})

test('after a run settles, a large idle session is compacted', async () => {
  const h = harness()
  await h.run('idle 0.001')
  await h.fire('agent_settled', {})
  await new Promise(r => setTimeout(r, 200))
  assert.equal((h.compacts[0] as { customInstructions?: string } | undefined)?.customInstructions, 'context-rem:idle')
})

test('while Pi keeps the cache warm, idle compaction waits', async () => {
  const h = harness()
  await h.run('idle 0.001')
  await h.fire('cache_warming_decision', { action: 'warm' })
  await h.fire('agent_settled', {})
  await new Promise(r => setTimeout(r, 200))
  assert.equal(h.compacts.length, 0)
})
