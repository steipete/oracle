# AGENTS.MD

Use Node 24 or 26 and the pnpm version pinned in `package.json`. Run `pnpm install --frozen-lockfile`, then `pnpm check` and `pnpm test`. See [Testing](docs/testing.md) for the packed CLI, MCP and browser checks.

## Browser tests

- ChatGPT project URLs: steipete@gmail.com -> https://chatgpt.com/g/g-p-691edc9fec088191b553a35093da1ea8-oracle/project; studpete@gmail.com -> https://chatgpt.com/g/g-p-69505ed97e3081918a275477a647a682/project. Prefer studpete URL if steipete project not found.
- Keep at least one or two signed-in Pro tests, including reattachment at the same effort level. Use faster models elsewhere when safe. Allow ten minutes to an hour for Pro. Never click or automate “Answer now” because it interrupts reasoning.
- Check Markdown lists and fences and verify that the captured answer differs from the prompt. For a stalled run, use `oracle status` and `oracle session <id> --render` before retrying.
- Keep the original tab open with `--browser-keep-browser --verbose` when investigating a browser failure. Check the saved Chrome port and process ID in the session metadata. A workspace URL may show an interstitial that needs manual clearance.
- For Windows changes, read and update [Windows work notes](docs/windows-work.md).

## Sessions and output

- Pro API models and API runs with Pro reasoning detach by default. Use `--wait` to stay attached. Browser runs wait by default.
- Use an isolated `ORACLE_HOME_DIR` for test sessions. The default `~/.oracle` also holds user configuration and browser profiles.
- CLI output: the first line of any top-level CLI start banner should use the oracle emoji, e.g. `🧿 oracle (<version>) ...`; keep it only for the initial command headline. Exception: the TUI exit message also keeps the emoji.

## Releases

- Add one grouped entry under `Unreleased` in `CHANGELOG.md` for each user-visible change.
- Review [manual tests](docs/manual-tests.md) for the affected paths before release. Live tests use real accounts and can incur API charges.
- Follow [the release workflow](docs/RELEASING.md) for signing, packaging and publication. Each beta needs a distinct prerelease version.
