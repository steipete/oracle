---
title: Quickstart
description: "Preview a prompt, send files through an API or browser, and replay a saved answer."
---

Start with [Install](install.md) if you need the CLI.

## 1. Pick a mode

Use `--engine api` with a [provider key](install.md#api-keys-optional), `--engine browser` with an account that has access to the requested model, or `--render` to inspect the bundle locally. Multi-model runs use the API.

With no engine or provider configured, Oracle checks `OPENAI_API_KEY` and `OPENROUTER_API_KEY` to choose the API for models that work with either engine. With neither key set it uses the browser. Pass `--engine api` explicitly if you only have a Gemini key and want to use the Gemini API.

## 2. Your first run

### API mode

```bash
# Set OPENAI_API_KEY in your environment first.
oracle --engine api --wait -p "Audit the storage layer for race conditions" \
  --file "src/storage/**/*.ts" \
  --file "!**/*.test.ts"
```

Oracle prints the assistant's reply on stdout and stores the run under `~/.oracle/sessions/<id>/`.

### Browser mode (no API key)

Sign in to ChatGPT in the Chrome window Oracle opens.

```bash
oracle --engine browser --browser-manual-login \
  --browser-keep-browser --browser-input-timeout 120000 \
  -p "Reply with a short greeting"
```

Subsequent runs reuse the saved profile.

```bash
oracle --engine browser --browser-manual-login \
  --browser-auto-reattach-delay 5s \
  --browser-auto-reattach-interval 3s \
  --browser-auto-reattach-timeout 60s \
  -p "Audit the storage layer for race conditions" \
  --file "src/storage/**/*.ts"
```

`--browser-manual-login` skips Keychain cookie copy (no permission popups) and reuses a persistent automation profile under `~/.oracle/browser-profile`. This is the recommended browser authentication path. Live Chrome cookie copying is disabled by default; existing setups that intentionally depend on it can add `--browser-cookie-sync` or set `browser.cookieSync=true`.

### Render and copy

```bash
oracle --render --copy -p "Architecture review" --file "src/**/*.ts"
```

The bundle is on your clipboard. Paste it into ChatGPT, Claude, Gemini, AI Studio, or wherever you want the answer.
Generated text context includes stable `Lines:` ranges and `N |` prefixes for `path:line` citations. Direct browser file uploads and ZIP bundles keep the original file contents.

## 3. Preview before you spend

```bash
oracle --dry-run summary --files-report \
  -p "Audit the storage layer for race conditions" \
  --file "src/**/*.ts"
```

In API mode, `--dry-run summary` lists per-file token counts and estimates the request size, including overhead and the search allowance. Browser previews describe the composer and planned uploads. Use `--dry-run full` to read the assembled prompt.

For scripts, `--dry-run json` writes one JSON object to stdout. Diagnostics go to stderr. The output can contain the prompt and file contents, so treat it like the original files.

```bash
oracle --engine api --dry-run json -p "Review this package" --file package.json |
  jq '{model, tokenEstimate, files}'
```

## 4. Multi-model cross-check

Check the provider routes before sending the same prompt to three models.

```bash
oracle doctor --providers --models latest,gemini,claude
```

```bash
oracle -p "Cross-check the data layer assumptions" \
  --models latest,gemini,claude \
  --allow-partial --write-output /tmp/oracle-panel.md \
  --file "src/**/*.ts"
```

`--allow-partial` lets the command succeed if at least one model answers. Oracle reports usage and writes separate files for each answer. See [Multi-model](multimodel.md) for the output formats.

## 5. Reattach to a long run

Pro API runs normally detach. Use `--wait` to stay attached or use the session ID to reattach later.

```bash
oracle status --hours 24
oracle session <id> --render
```

For browser runs, `--browser-auto-reattach-*` polls the existing ChatGPT tab when the page redirects mid-load. See [Sessions](sessions.md) for the full lifecycle.

## 6. Wire it into your coding agent

See [Agents](agents.md) for project instructions or [MCP](mcp.md) to connect your client to `oracle-mcp`.

## Where to go next

- [Model catalog](models.md) — aliases, limits, and prices.
- [Browser Mode](browser-mode.md) — full reference for `--engine browser`.
- [Configuration](configuration.md) — defaults in `~/.oracle/config.json`.
- [Followups](followup.md) — continue an existing run with new files.
