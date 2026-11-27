// context-rem-trigger: starts compactions for context-rem.
//
// Claude Code never lets a mod's hooks hear a compaction that the same mod
// started, so context-rem asks this plugin to start them. It does nothing
// else: one hidden command that, once the session is idle, compacts with
// instructions that only context-rem answers.
//
// It works in an interactive terminal session only: Desktop's Code tab, SDK
// and headless sessions refuse a plugin's direct compaction call. There
// /compact and automatic compaction still reach context-rem.
//
// Before its first compaction it sends a probe, which context-rem answers
// by declining. If Claude Code's own compaction would run instead
// (context-rem missing or disabled, or Claude Code's guard passing compactions
// past it because managed settings don't make it the organization's plugin),
// the PreCompact hook in hooks.json blocks the probe and this plugin starts
// nothing more, so no request can fall back to a main-model compaction.

import type { EngineInterface, On } from 'claude-code'

export const COMMAND = 'context-rem-trigger'
export const MARKER = 'context-rem:'
export const PROBE = `${MARKER}probe`
export const PROBE_OK = 'context-rem: probe ok'

type Verdict = 'unknown' | 'heard' | 'bypassed'

let verdict: Verdict = 'unknown'
let busy = false
let toldBypass = false
/** Only an interactive terminal session takes a plugin's compaction call. */
let isTerminal = true

export function register(on: On): void {
  on('session.start', async ($, e, next) => {
    verdict = 'unknown'
    busy = false
    toldBypass = false
    isTerminal = e.isInteractive && e.surface === 'terminal'
    try {
      await $.command.register({
        name: COMMAND,
        description: 'Starts a compaction for context-rem (internal)',
        isHidden: true,
      })
    } catch (err) {
      $.ui.log(`could not add its command (${errorText(err)}); /ctx-rem now and idle compaction won't run`)
    }
    return next(e)
  })

  on('command.run', { command: COMMAND }, async ($, e) => {
    const reason = e.args.trim() === `${MARKER}idle` ? 'idle' : 'now'
    // A compaction can't start inside a command's run: start it just after.
    $.clock.after(0, () => {
      void compactFor($, reason)
    })
    return {}
  }).catch(() => ({}))
}

async function compactFor($: EngineInterface, reason: 'idle' | 'now'): Promise<void> {
  if (busy) return
  if (!isTerminal) {
    if (reason === 'now') $.ui.log('/ctx-rem now needs an interactive terminal session; /compact still uses the cheap model here')
    return
  }
  busy = true
  try {
    if (verdict === 'unknown') verdict = await probe($)
    if (verdict === 'bypassed') {
      if (!toldBypass) {
        toldBypass = true
        $.ui.log(
          "Claude Code's own compaction would answer here, not context-rem's, so /ctx-rem now and idle compaction stay off for this session. Check that context-rem is enabled. On a machine with managed settings, or with a Team or Enterprise sign-in, Claude Code's guard (cc-plugin-sec-default) lets only the organization's plugins answer compactions: managed settings must declare the context-rem marketplace in extraKnownMarketplaces and list both plugins in enabledPlugins and appendPlugins (README: Install with managed settings).",
        )
      }
      return
    }
    if (verdict !== 'heard') {
      if (reason === 'now') $.ui.log('not compacted · the session was busy; try /ctx-rem now again')
      return
    }
    const result = await compactWith($, `${MARKER}${reason}`)
    // context-rem reports its own outcomes; say only what came from elsewhere.
    if (result.skip !== undefined && !result.skip.startsWith('context-rem')) {
      $.ui.log(`not compacted · ${result.skip}`)
    }
  } catch (err) {
    if (reason === 'now') $.ui.log(`not compacted · ${errorText(err)}`)
  } finally {
    busy = false
  }
}

/** Asks for a compaction that context-rem declines with PROBE_OK. */
async function probe($: EngineInterface): Promise<Verdict> {
  try {
    const result = await compactWith($, PROBE)
    return result.skip === PROBE_OK ? 'heard' : 'bypassed'
  } catch {
    return 'unknown'
  }
}

/** One compaction with these instructions: `{ skip }` when it didn't happen. */
async function compactWith($: EngineInterface, instructions: string): Promise<{ skip?: string }> {
  const result = await $.session.compact({ instructions })
  return result.skip === undefined ? {} : { skip: result.skip }
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err)
}

/** For tests: forget module state between them. */
export function resetForTests(): void {
  verdict = 'unknown'
  busy = false
  toldBypass = false
  isTerminal = true
}
