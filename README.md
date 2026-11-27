# context-rem

[![Tests](https://github.com/3mrfouad/context-rem/actions/workflows/test.yml/badge.svg)](https://github.com/3mrfouad/context-rem/actions/workflows/test.yml)
[![License: MIT](https://img.shields.io/badge/License-MIT-yellow.svg)](LICENSE)

Named after REM sleep, when the brain sorts the day's memories: context-rem tidies a session's context while you're away.

Cheaper long Claude Code sessions. When a session compacts, a small model (Haiku by default) writes the summary instead of your main model, and the recent turns and every message you typed are kept word for word. When a session sits idle long enough for the prompt cache to expire, it compacts on its own, so your next message re-caches a small context instead of the whole session.

## Why

A long session costs in two ways: every request re-reads the whole context, and after a break the whole context is written to the prompt cache again. Compaction shrinks the context, but Claude Code's own compaction has your main model read all of it to write the summary. context-rem has a small model write the summary instead, from a transcript with file contents and long tool output left out, at a small fraction of the price per token.

Because the summary is cheap, the right time to compact an idle session is just after the cache has expired: nothing cached is lost, and your next message re-caches a small context instead of the whole session.

## Install

From the GitHub marketplace:

```text
/plugin marketplace add 3mrfouad/context-rem
/plugin install context-rem@context-rem
```

Or from your shell, in one step:

```bash
claude plugin install context-rem --marketplace 3mrfouad/context-rem
```

This installs `context-rem` and its companion `context-rem-trigger`. Start a new session, or run `/reload-plugins`. Requires Claude Code 2.1.287 or later; tested on 2.1.332. Works with a Claude subscription or an API key, and needs no extra key: summaries are written with your session's own login.

## Use

Nothing to do: `/compact`, Claude Code's automatic compaction and idle sessions all go through context-rem. To see and change what it does:

| Command | What it does |
| :- | :- |
| `/ctx-rem` | Context size, prompt cache state and re-cache cost, settings |
| `/ctx-rem report` | What this session's compactions cost and saved, and totals for all sessions on this machine |
| `/ctx-rem now` | Compact now with the cheap model |
| `/ctx-rem on` / `off` | Compact automatically once the prompt cache has expired (default on) |
| `/ctx-rem keep 20k` | Recent turns kept word for word, in tokens (default 20k) |
| `/ctx-rem min 100k` | Smallest context idle compaction acts on (default 100k) |
| `/ctx-rem model haiku` | Model that writes summaries (default `haiku`; `sonnet` for richer summaries) |
| `/ctx-rem replace on` / `off` | Use the cheap model for `/compact` and automatic compaction too (default on) |

Settings are saved for all your sessions on this machine.

## How it works

context-rem is a Claude Code [mod](https://code.claude.com/docs/en/plugins/mods/overview): a plugin whose JavaScript hooks run inside Claude Code.

- **It answers the compaction itself.** Its `session.compact` hook returns the new conversation, so Claude Code makes no main-model summary request at all. That covers `/compact`, the automatic compaction near the context limit, and Claude Code's own idle compaction.
- **What it keeps:** the most recent turns (up to `keep` tokens) exactly as they were, cut at a user message so no tool call is separated from its result and no running call is dropped. Every message you typed in the summarized part is copied into the summary word for word, and carried forward through later compactions.
- **What the summarizer sees:** the older turns with file contents dropped (files can be re-read), long tool output shortened and harness reminders removed. Anything over about 70k tokens is summarized in parts and merged, so each call stays in Haiku 5.5's cheaper price band.
- **When the cheap model fails:** `/compact` and automatic compaction fall back to Claude Code's own. Idle compaction and `/ctx-rem now` just skip, so they can never cost a main-model compaction.
- **Idle:** after each turn it sets a timer for 15 seconds after the prompt cache expires: 5 minutes with an API key, 1 hour on a subscription. When it fires, if the session is idle, nothing has compacted it since the last turn, and the context is at least `min` tokens, it compacts.
- **Resume:** resuming a session whose cache has expired (at least `min` tokens) compacts it before your first message re-caches all of it.
- **Precomputed summaries:** Claude Code prepares a summary ahead of its automatic compaction. context-rem declines that step, so nothing is summarized twice; it summarizes when the compaction actually runs.
- **Why two plugins:** Claude Code never lets a mod answer a compaction that the same mod started. So `/ctx-rem now` and idle compaction are started by `context-rem-trigger`, and `context-rem` answers them. Before its first compaction, the trigger sends a probe that context-rem declines. If Claude Code's own compaction would answer instead, a PreCompact hook blocks the probe and the trigger starts nothing, rather than risk a main-model compaction.

### What /ctx-rem report measures

The report counts tokens; it doesn't price them, because prices change and a subscription doesn't bill per token.

- **Context before and after** each compaction: before is Claude Code's count for the last request, after is the API's count for the first request that follows.
- **Requests since**, counted one by one, for the main conversation only.
- **Fewer tokens read** (idle compaction and cold resume only): the difference between before and after, times the requests since. Without that compaction nothing else would have shrunk the session, so each of those requests would have carried the difference. The first one writes the cache, the rest read it.
- **Main-model summaries avoided** (`/compact`, `/ctx-rem now`, automatic compaction): Claude Code would have compacted anyway, with your session's model reading the whole context to write the summary. The report shows that context size and which model wrote the summary instead.
- **Summarizer tokens**, in and out, exactly as the API reported them. They're shown apart from your main model's tokens, since a summarizer token costs much less.

Totals for all sessions on this machine are kept in the plugin's own storage.

### With Claude Code's own idle compaction

On a subscription, Claude Code itself compacts sessions of 200k tokens or more about 54 minutes into a break, while the one-hour cache is still warm. context-rem answers that compaction with the cheap model too. For smaller sessions, its own timer compacts just after the hour.

## Prior art

| Project | What it does | Who writes the summary |
| :- | :- | :- |
| Claude Code's idle compaction | compacts ≥200k-token sessions ~54 min into a break, 1-hour cache only | your main model |
| [claude-idle-compact](https://github.com/davidar/claude-idle-compact) (Anthropic directory), [claude-idle-compactor](https://github.com/intenex/claude-idle-compactor), [claude-self-compact](https://github.com/jiro-prog/claude-self-compact), [cachekeeper](https://github.com/the-cybersapien/claude-cache), [claude-code-idle-compact](https://github.com/nitsanavni/claude-code-idle-compact), [idle-compact](https://github.com/softwaresoftware-dev/idle-compact) | compact after 20 to 55 idle minutes, mostly while the cache is still warm | your main model |
| [haiku-compact](https://github.com/kjhq/haiku-compact) | Haiku summary for `/compact haiku`, offered when the cache is cold and run on a cold resume; plain `/compact` and auto-compaction are left alone | Haiku |
| [claude-contextmanagement](https://github.com/joaovitor2763/claude-contextmanagement) | PreCompact hook runs `claude -p --model haiku` for a cumulative summary that hooks inject; the main model still writes a short one | both |
| [claude-smart-compact](https://github.com/mdseyam-as/claude-smart-compact) | Haiku picks the moment and lists what must survive | your main model |
| [morph-compact](https://github.com/morphllm/morph-claude-code-plugin) | injects Morph's summary through PreCompact and SessionStart hooks | Morph, with Claude Code's summarizer still running |
| context-rem | answers every compaction, compacts after the cache expires and on a cold resume | a cheap model, in place of Claude Code's summarizer |

What's different here: one hook replaces Claude Code's summarizer for every compaction of the main conversation, including Claude Code's own idle compaction and the ones other plugins start, and idle compaction waits until the cache has expired, which only makes sense when the summary is cheap. There is also an open request for a native setting, [`compactModel`](https://github.com/anthropics/claude-code/issues/12660).

## Limits

- A Haiku summary is less nuanced than your main model's. Keeping recent turns and your own messages word for word covers most of what matters; `/ctx-rem model sonnet` trades some savings for a better summary, and `/ctx-rem replace off` leaves `/compact` to Claude Code.
- Claude Code's own compaction also re-reads up to five recently edited files afterwards; context-rem keeps the recent turns instead, and Claude reads files again as needed.
- On a machine with managed settings, or signed in with a Team or Enterprise plan, Claude Code keeps installed mods from answering compactions. There the trigger detects it, stays off, and `/compact` behaves as usual.
- Subagents' compactions are left to Claude Code.
- `/ctx-rem now`, idle compaction and cold-resume compaction need an interactive terminal session: Desktop's Code tab, SDK and headless sessions refuse a plugin's compaction call. `/compact` and automatic compaction use the cheap model everywhere.
- On Windows without Git Bash the probe's PreCompact guard can't run.

## Develop

```bash
claude --plugin-dir plugins          # load both plugins from this checkout; edits reload live
claude plugin test plugins/context-rem
claude plugin test plugins/context-rem-trigger
claude plugin validate . --strict
```

The tests run on Claude Code's own test host, with no sign-in or network. `.github/workflows/test.yml` runs validation and tests on every push. To release, bump `version` in both `plugin.json` files; users get the update when their marketplace refreshes.

`plugins/context-rem/hooks/core.ts` holds the logic as plain functions with no Claude Code calls, so it can be ported to other harnesses.

## License

MIT
