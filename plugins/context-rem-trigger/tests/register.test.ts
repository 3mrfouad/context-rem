import type { On } from 'claude-code'
import { describe, expect, mock, test } from 'claude-code/testing'
import type { Engine } from 'claude-code/testing'

import { COMMAND, PROBE, PROBE_OK } from '../hooks/register'

const SESSION = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

/** Beneath the plugin: context-rem's answer (`heard`), Claude Code's PreCompact block (`blocked`), or a busy session. */
function world(on: On, mode: 'heard' | 'blocked' | 'busy') {
  const asked: string[] = []
  const logs: string[] = []
  const clock = mock.clock(on, { now: 0 })
  on('session.start', ($, e) => ({ cwd: e.cwd }))
  on('command.register', ($, e) => ({ value: { command: e.name } }) as never)
  on('ui.log', ($, e) => {
    logs.push(e.text)
    return { value: undefined }
  })
  on('session.compact', ($, e) => {
    asked.push(e.instructions ?? '')
    if (mode === 'busy') throw new Error('a turn is in flight; the conversation compacts between turns')
    if (e.instructions === PROBE) {
      return mode === 'heard' ? { skip: PROBE_OK } : { skip: 'Compaction blocked by PreCompact hook: context-rem probe, not a real compaction' }
    }
    return { messages: [{ role: 'user', text: 'compacted', toolUses: [] }] }
  })
  return { asked, logs, clock }
}

const request = ($: Engine, args: string) =>
  $.command.run({ command: COMMAND, args, origin: { kind: 'plugin', name: 'context-rem' }, presentation: { isFullscreen: false, columns: 100 } } as never)

describe('context-rem-trigger', () => {
  test('probes once, then compacts with the reason as instructions', async ($, on) => {
    const w = world(on, 'heard')
    await $.session.start(SESSION)
    expect(await request($, 'context-rem:idle')).toEqual({})
    await w.clock.settle()
    expect(w.asked).toEqual([PROBE, 'context-rem:idle'])
    await request($, 'context-rem:now')
    await w.clock.settle()
    expect(w.asked).toEqual([PROBE, 'context-rem:idle', 'context-rem:now'])
    expect(w.logs).toEqual([])
  })

  test('when Claude Code\u2019s own compaction would answer, it never compacts and says so once', async ($, on) => {
    const w = world(on, 'blocked')
    await $.session.start(SESSION)
    await request($, 'context-rem:idle')
    await w.clock.settle()
    await request($, 'context-rem:now')
    await w.clock.settle()
    expect(w.asked).toEqual([PROBE])
    expect(w.logs.length).toBe(1)
    expect(w.logs[0]).toContain("Claude Code's own compaction would answer here")
    expect(w.logs[0]).toContain('extraKnownMarketplaces')
    expect(w.logs[0]).toContain('appendPlugins')
  })

  test('a busy session leaves the verdict open and tries again next time', async ($, on) => {
    const w = world(on, 'busy')
    await $.session.start(SESSION)
    await request($, 'context-rem:now')
    await w.clock.settle()
    expect(w.logs.some(l => l.includes('the session was busy'))).toBe(true)
    await request($, 'context-rem:idle')
    await w.clock.settle()
    expect(w.asked).toEqual([PROBE, PROBE])
  })

  test('outside an interactive terminal it stands down and says so for /ctx-rem now', async ($, on) => {
    const w = world(on, 'heard')
    await $.session.start({ surface: null, isInteractive: false, cwd: '/work' })
    await request($, 'context-rem:idle')
    await request($, 'context-rem:now')
    await w.clock.settle()
    expect(w.asked).toEqual([])
    expect(w.logs).toEqual(['/ctx-rem now needs an interactive terminal session; /compact still uses the cheap model here'])
  })
})
