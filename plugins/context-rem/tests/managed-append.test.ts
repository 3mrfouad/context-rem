// Under managed settings Claude Code seats its guard (cc-plugin-sec-default)
// outermost, and it sends every compaction past the plugins a person
// installed, on to the append tier. A stand-in guard here does the same.
import type { On } from 'claude-code'
import { expect, mock, test, tier } from 'claude-code/testing'

import { conversation } from './fixtures'

tier('append')

const guard = {
  name: 'guard',
  tier: 'prepend' as const,
  register(on: On) {
    on('session.compact', ($, e, next) => next.to(e, 'append'))
  },
}

test('listed in managed appendPlugins, context-rem answers the compaction the guard passes on', { plugins: [guard] }, async ($, on) => {
  mock.clock(on, { now: 0 })
  mock.store(on)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }) as never)
  on('ui.log', () => ({ value: undefined }))
  on('session.usage', () => ({ value: { startedAt: 0, context: { window: 1_000_000, tokens: 150_000, percent: 15 }, rateLimits: [] } }) as never)
  on('session.model', () => ({ value: 'claude-opus-5-5' }))
  on('session.id', () => ({ value: 's' }))
  on('model.complete', () => ({
    value: { isAnswered: true, text: `<summary>${'summary line\n'.repeat(20)}</summary>`, model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
  }) as never)
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'CORE', toolUses: [] }] }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const result = await $.session.compact({ trigger: 'manual', messages: conversation(8) } as never)
  expect(result.messages?.[0]?.text).toContain('context-rem plugin')
})
