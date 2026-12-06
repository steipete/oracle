# Anthropic (Claude)

Oracle supports Claude through the Messages API. Set `ANTHROPIC_API_KEY` and use `--engine api`. The `claude` alias defaults to **Claude Opus 5.5**. `fable`, `opus`, `sonnet`, and `haiku` select `claude-fable-5-2`, `claude-opus-5-5`, `claude-sonnet-5-5`, and `claude-haiku-5-5` respectively. Public display names such as `"Claude Sonnet 5.5"` also work.

```bash
oracle --engine api --model claude --prompt "Review this design" --file docs/design.md
oracle --engine api --model claude-sonnet-5-5 --reasoning-effort high --file "src/**/*.ts" --prompt "Find concurrency bugs"
oracle --models gpt-6.2-astra,claude-opus-5-5 --prompt "Review this migration" --file migrations/0042.sql
```

Claude 5 supports 1M input and 128K output tokens. Oracle caps Haiku's input at 100K to stay in its lowest price tier. See the [current catalog](models.md) for prices and provider sources. Token counts from `@anthropic-ai/tokenizer` remain estimates; API usage is authoritative.

The adapter forwards system instructions, `--max-output`, and adaptive thinking with the selected `--reasoning-effort`. Fable/Sonnet default to high; Opus/Haiku use medium. Low, medium, high, xhigh, and max are accepted. `--reasoning-mode` belongs to OpenAI's Responses API and is rejected for Claude.

Claude runs in the foreground. Responses-style background retrieval and web search are not implemented by Oracle's Claude adapter, even though the provider offers search tools. `--base-url` / `apiBaseUrl` and `ANTHROPIC_BASE_URL` can override its endpoint.

The older `claude-4.6-sonnet` alias keeps selecting `claude-sonnet-4-6`. Opus 4.1 retired August 5, 2026 and Sonnet 4.5 retired November 30, 2026; use the current explicit models instead. An unknown explicit provider ID passes through rather than silently changing its version. Cached-token prices and tool charges are not part of the displayed cost estimate.
