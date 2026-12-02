# Changelog

## [0.3.1]

- Idle compaction runs when Claude Code doesn't report the prompt cache, assuming a 1h TTL.

## [0.3.0]

- Every summary keeps the files changed, the to-do list as last written and the last tool error, read from the tool calls.
- The report records Claude Code's own compactions with their measured tokens, and `/ctx-rem report json` exports every stored compaction.
- Summaries can be prepared ahead of an automatic compaction; when it runs, only what came after is summarized and merged.
- `/ctx-rem model haiku,sonnet` tries models in order.
- An icon, links and plainer descriptions for the plugin listing.
- A Pi extension that uses the same summarizer: `pi install git:github.com/3mrfouad/context-rem`.

## [0.2.0]

- Subagents' compactions are summarized too (`/ctx-rem agents on|off`).

## [0.1.1]

- Install with managed settings, and early results.

## [0.1.0]

- First release.
