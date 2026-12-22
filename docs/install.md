---
title: Install
description: "Install Oracle via Homebrew, npm, or run on demand with npx. Node 24+ required."
---

## Homebrew (macOS / Linux)

```bash
brew install steipete/tap/oracle
```

The tap also publishes the `oracle-notifier` macOS helper used by long-running browser runs.

## npm / pnpm

```bash
npm install -g @steipete/oracle
# or
pnpm add -g @steipete/oracle
```

Requires Node **24 or newer**. After install:

```bash
oracle --help
oracle --version
```

## Run without installing

```bash
npx -y @steipete/oracle --help
pnpx @steipete/oracle --help
```

For repeatable CI runs, pin the package to a [published version](https://www.npmjs.com/package/@steipete/oracle?activeTab=versions).

## API keys (optional)

For `--engine api`, set the environment variables for your provider.

| Provider     | Environment variables                                                      |
| ------------ | -------------------------------------------------------------------------- |
| OpenAI       | `OPENAI_API_KEY`                                                           |
| Azure OpenAI | `AZURE_OPENAI_API_KEY`, `AZURE_OPENAI_ENDPOINT`, `AZURE_OPENAI_DEPLOYMENT` |
| Google       | `GEMINI_API_KEY`                                                           |
| Anthropic    | `ANTHROPIC_API_KEY`                                                        |
| xAI          | `XAI_API_KEY`                                                              |
| OpenRouter   | `OPENROUTER_API_KEY`                                                       |

See the [model catalog](models.md) for supported IDs, [Configuration](configuration.md) for engine defaults, or [Browser Mode](browser-mode.md) to sign in without an API key.

## Where Oracle stores state

| Path                       | Contents                                                 |
| -------------------------- | -------------------------------------------------------- |
| `~/.oracle/config.json`    | Defaults (JSON5). See [Configuration](configuration.md). |
| `~/.oracle/sessions/<id>/` | Run logs, bundles, transcripts, generated artifacts      |
| `~/.oracle/cookies.json`   | (Optional) inline ChatGPT cookies for browser mode       |

Override the root with `ORACLE_HOME_DIR=/some/path` if you'd rather keep state under XDG config or per-project.

## Updating

```bash
brew upgrade oracle      # Homebrew
npm update -g @steipete/oracle
```

`oracle --version` reports the current build. Releases land on [GitHub Releases](https://github.com/steipete/oracle/releases) with notes copied from the [changelog](https://github.com/steipete/oracle/blob/main/CHANGELOG.md).
