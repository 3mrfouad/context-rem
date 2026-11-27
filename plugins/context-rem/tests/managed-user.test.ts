// The same guard with context-rem installed as a person's plugin (the user
// tier, the default): the compaction goes past it to Claude Code's own.
import type { On } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

import { conversation } from './fixtures'

const guard = {
  name: 'guard',
  tier: 'prepend' as const,
  register(on: On) {
    on('session.compact', ($, e, next) => next.to(e, 'append'))
  },
}

test('not listed by managed settings, context-rem is passed over and Claude Code compacts', { plugins: [guard] }, async ($, on) => {
  const models: string[] = []
  mock.clock(on, { now: 0 })
  mock.store(on)
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }) as never)
  on('ui.log', () => ({ value: undefined }))
  on('model.complete', ($, e) => {
    models.push(String(e.model))
    return { value: { isAnswered: false, reason: 'refused', usage: { input_tokens: 0, output_tokens: 0, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } } } as never
  })
  on('session.compact', () => ({ messages: [{ role: 'user', text: 'CORE', toolUses: [] }] }))
  await $.session.start({ surface: 'terminal', isInteractive: true, cwd: '/work' })
  const result = await $.session.compact({ trigger: 'manual', messages: conversation(8) } as never)
  expect(result.messages?.[0]?.text).toBe('CORE')
  expect(models).toEqual([])
})
