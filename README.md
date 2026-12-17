# devrage

Scan local coding-agent conversations for profanity in your prompts, recurring phrases in assistant replies, and estimated API costs. This fork of [gricha/devrage](https://github.com/gricha/devrage) adds activity charts, Grok sessions, Cursor transcripts, and support for current T3 Code and OpenCode databases.

```sh
devrage                          # scan all local history
devrage scan --week              # show prompt stats for the last seven days
devrage slop --agent codex       # find repeated AI writing patterns
devrage cost --month             # print estimates and a local HTML report
devrage cost --agent t3code --day
```

Use `--agent` to select Claude, Codex, Cursor, Grok, OpenCode, Amp, Cline, Pi, T3 Code, or Zed. Run `devrage cost --help` for agents with token usage. **T3 Code is opt-in** because its messages and usage overlap with the underlying agents. Pass `--agent t3code` to any command to report on T3 alone.

All commands accept `--since 2026-01-01`, `--days 3`, `--week`, or `--month`. CLI filters use rolling 24-hour periods. The HTML report groups usage by UTC calendar day. Date-filtered scans skip old transcript files and omit undated Cursor database records. Run without a date filter to include them.

Session content stays local. The cost command fetches public rates from [models.dev](https://models.dev) and caches them for seven days. Use `--refresh-prices` to refresh early. Estimates exclude unpriced requests and can differ from your bill. T3 v2 contributes one record per complete main-agent turn, priced at base rates because individual request sizes are unavailable.

## Development

Use Node.js 20 or newer. The repo uses an npm lockfile. The test suite uses the optional native SQLite driver for its fixtures.

```sh
npm ci
bun run test
bun run typecheck
bun run lint
bun run format
```

The test command builds the CLI and library. Run `bun run build` to rebuild them separately from the tests.

![devrage report](assets/devrage-report.png)
