import type { SessionMessage, SessionUsage, ToolUseSummary } from 'claude-code'

export const user = (text: string): SessionMessage => ({ role: 'user', text, toolUses: [] })

export const assistant = (text: string, toolUses: ToolUseSummary[] = []): SessionMessage => ({ role: 'assistant', text, toolUses })

export const call = (tool_use_id: string, tool: string, input: Record<string, unknown>, text?: string): ToolUseSummary => ({
  tool_use_id,
  tool,
  input,
  ...(text !== undefined && { text }),
})

export const results = (...pairs: Array<[string, string]>): SessionMessage => ({
  role: 'user',
  text: '',
  toolUses: [],
  toolResults: pairs.map(([tool_use_id, text]) => ({ tool_use_id, text, isError: false })),
})

/** A session of `turns` turns, each about 6.5k tokens: prompt, a test run with long output, an answer. */
export function conversation(turns: number): SessionMessage[] {
  const rows: SessionMessage[] = []
  for (let t = 0; t < turns; t++) {
    const id = `call-${t}`
    const output = `run ${t}\n${'test output line\n'.repeat(1_100)}done ${t}`
    rows.push(
      user(`turn ${t}: please fix failing test number ${t}`),
      assistant(`Running the tests for turn ${t}.`, [call(id, 'Bash', { command: `npm test -- ${t}` }, output)]),
      results([id, output]),
      assistant(`Turn ${t} is fixed.`),
    )
  }
  return rows
}

export const SESSION = { surface: 'terminal' as const, isInteractive: true, cwd: '/work' }

export const PRESENTATION = { isFullscreen: false, columns: 100 }

export const usage = (over: Partial<SessionUsage> & { tokens?: number; expiresAt?: number; isWarm?: boolean; ttl?: '5m' | '1h' }): SessionUsage => ({
  startedAt: 0,
  context: { window: 1_000_000, tokens: over.tokens ?? 150_000, percent: 15 },
  rateLimits: [],
  promptCache: {
    isWarm: over.isWarm ?? true,
    expiresAt: over.expiresAt ?? 300_000,
    ttl: over.ttl ?? '5m',
    recacheTokens: over.tokens ?? 150_000,
  },
})

export const SUMMARY = `<summary>
## Goal and requests
- Fix the failing tests one at a time (turns 0 to 7).
## Work done and current state
- Turns 0 to 4 fixed; tests pass for those.
</summary>`
