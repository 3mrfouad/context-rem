import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'

import { MARKER, PROBE_OK, SUMMARY_PREFIX, TRIGGER_COMMAND } from '../hooks/core'
import { conversation } from './fixtures'

const SESSION = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

/**
 * A stand-in for context-rem-trigger (tests can't import outside this
 * folder; that plugin's own tests cover its logic). Inline plugins load in an
 * environment of their own, so it is self-contained and reports by $.ui.log.
 */
const stubTrigger = {
  name: 'context-rem-trigger',
  register(on: On) {
    on('command.run', { command: 'context-rem-trigger' }, async ($, e) => {
      $.clock.after(0, () => {
        void (async () => {
          const probe = await $.session.compact({ instructions: 'context-rem:probe' })
          $.ui.log(`stub probe: ${probe.skip ?? 'compacted'}`)
          if (probe.skip !== 'context-rem: probe ok') return
          const real = await $.session.compact({ instructions: e.args })
          $.ui.log(`stub real: ${real.skip ?? real.messages?.[0]?.text?.slice(0, 120) ?? ''}`)
        })()
      })
      return {}
    })
  },
}

describe('with a trigger plugin beside it', () => {
  test('compactions another plugin starts reach context-rem, never Claude Code', { plugins: [stubTrigger] }, async ($, on) => {
    const seenByCore: string[] = []
    const clock = mock.clock(on, { now: 0 })
    mock.store(on)
    on('session.start', ($, e) => ({ cwd: e.cwd }))
    on('command.register', ($, e) => ({ value: { command: e.name } }) as never)
    const logs: string[] = []
    on('ui.log', ($, e) => {
      logs.push(e.text)
      return { value: undefined }
    })
    on('model.complete', () => ({
      value: { isAnswered: true, text: `<summary>${'summary line\n'.repeat(20)}</summary>`, model: 'claude-haiku-5-5', usage: { input_tokens: 1, output_tokens: 1, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 } },
    }) as never)
    // The kit's session has no transcript of its own: hand it one, as Claude Code would.
    on('session.compact', ($, e) => {
      seenByCore.push(e.instructions ?? '')
      return { messages: [{ role: 'user', text: 'CORE', toolUses: [] }] }
    })
    on('session.messages', () => ({ value: conversation(8) }) as never)

    await $.session.start(SESSION)
    await $.command.run({ command: TRIGGER_COMMAND, args: `${MARKER}now`, origin: { kind: 'plugin', name: 'context-rem' }, presentation: { isFullscreen: false, columns: 100 } } as never)
    await clock.settle()
    await clock.settle()

    expect(seenByCore).toEqual([])
    expect(logs).toContain(`stub probe: ${PROBE_OK}`)
    const real = logs.find(l => l.startsWith('stub real: '))
    // Answered by context-rem: its summary, or its own skip if the kit gave it no rows.
    expect(real !== undefined && (real.includes(SUMMARY_PREFIX) || real.startsWith('stub real: context-rem:'))).toBe(true)
  })
})
