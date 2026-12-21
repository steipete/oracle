# Testing quickstart

Use Node 24 or 26 and the pnpm version declared in `package.json` for development. Vitest 5 excludes Node 25; Oracle's runtime requirement remains Node >=24. Run `pnpm install --frozen-lockfile` first, which also builds the CLI entrypoints used by integration tests.

CI runs the full suite on Node 24 and 26 across Linux, macOS, and Windows. macOS tests and release packaging use the Apple Silicon `xcode-27` runner; the signed notifier keeps its explicit macOS 13 target and artifact check. The Linux Node 24 job runs `pnpm test:coverage`, producing text and LCOV reports in `coverage/`. Coverage includes covered and uncovered `src/**/*.ts` files, with the existing interactive/IPC exclusions in `vitest.config.ts`. Vitest's other generated reports and attachments live in the ignored `.vitest/` directory. See the [Vitest 5 migration guide](https://vitest.dev/guide/migration/).

- Run `pnpm check` for formatting, TypeScript and lint checks. Run `pnpm test` for Vitest and `pnpm test:packed-cli` for the packaged CLI.
- Gemini unit/regression: `pnpm vitest run tests/gemini.test.ts tests/gemini-web`.
- `pnpm test:browser` builds the CLI, checks the DevTools port and runs live Chrome tests for uploads, Markdown and reattachment. It requires a signed-in test profile. The reattachment case keeps Chrome running because another session can share the process. Close a dedicated test browser after the run.
- `pnpm test:pro` runs the OpenAI foreground and background suite. `pnpm test:live` runs the rest of `tests/live`, including browser tests. Both commands enable live tests and can incur charges. Configure the required provider credentials first.
- Gemini web (cookie) live smoke: `ORACLE_LIVE_TEST=1 pnpm vitest run tests/live/gemini-web-live.test.ts` (requires a signed-in Chrome profile at `gemini.google.com`).
- Run `pnpm test:mcp` to build the CLI, run the MCP unit tests and check stdio discovery and session listing with MCPorter.
- If browser DevTools is blocked on WSL, allow the chosen port (`ORACLE_BROWSER_PORT`/`ORACLE_BROWSER_DEBUG_PORT`, defaults to 45871); see `scripts/test-browser.ts` output for firewall hints.

Provider-native evidence proof: after `pnpm run build`, run `node scripts/provider-native-capture-proof.mjs`. This executes the compiled capture module against recorded/synthetic responses, checks exact math bytes and independent hashes on disk, exercises challenge fallback, and verifies CLI flag registration without attaching to Chrome. A signed-in live run can additionally use `--browser-capture-provider-native`; inspect `browser.providerNativeCapture` and the two artifacts.

Recorded ChatGPT layout proof: after `pnpm run build`, run `node scripts/chatgpt-layout-proof.mjs` with `CHROME_PATH` pointing to Chromium on Linux. This uses sanitized completed/streaming DOM captures plus synthetic composer and picker inputs, blocks external requests, and checks turn identity, scoped copy/completion, Chat/Work follow-up safety, model switching, and intact multiline submission. It does not establish signed-in account behavior.
