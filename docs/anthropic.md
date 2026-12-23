# Anthropic (Claude)

Set `ANTHROPIC_API_KEY` and use `--engine api` to call Anthropic’s Messages API. Both `claude` and `opus` select **Claude Opus 5.6**. Use `sonnet` for **Claude Sonnet 5.6**, `fable` for Fable 5.2, or `haiku` for Haiku 5.5. Display names such as `"Claude Sonnet 5.6"` also work.

```bash
oracle --engine api --model claude --prompt "Review this design" --file docs/design.md
oracle --engine api --model claude-sonnet-5-6 --reasoning-effort high --file "src/**/*.ts" --prompt "Find concurrency bugs"
oracle --models claude-opus-5-6,claude-sonnet-5-6 --prompt "Review this migration" --file migrations/0042.sql
```

To keep using Opus or Sonnet 5.5, specify `claude-opus-5-5` or `claude-sonnet-5-5`. Oracle preserves those IDs in model lists, provider diagnostics and saved sessions.

## Thinking and output

Oracle sends your system instructions and `--max-output` along with adaptive thinking. Both 5.6 models always use adaptive thinking and default to `medium` effort. Opus 5.5 and Haiku 5.5 also default to `medium`. Sonnet 5.5 and Fable 5.2 default to `high`.

Use `--reasoning-effort low|medium|high|xhigh|max` to adjust thinking. For less thinking on 5.6, use `low`. Both models reject disabled thinking, `between_tools`, manual token budgets and sampling parameters. Oracle rejects `none` and OpenAI’s `--reasoning-mode` before dispatch.

The output budget covers both thinking and the answer. If generation hits the output or context limit, Oracle marks the response incomplete. The session log retains partial text and the session total includes reported usage. `--write-output` saves only complete answers, so a truncated response leaves the destination file untouched.

Opus 5.6 requires 30-day data retention unless your organization qualifies for zero data retention. See Anthropic’s migration guides for [Opus 5.6](https://platform.claude.com/docs/en/models/opus-5-6/migration-guide) and [Sonnet 5.6](https://platform.claude.com/docs/en/models/sonnet-5-6/migration-guide).

## Limits and cost

These Claude 5 models have a 1M-token context window and support up to 128K output tokens. Oracle sets Haiku’s default input budget to 100,000 tokens to stay in the cheaper tier. Use `--max-input` to raise it. At 100,001 input tokens, the **whole request** costs five times as much per token, including output, cache reads and cache writes. See the [model catalog](models.md) for both rates.

Local token counts are estimates. Oracle uses reported API usage to choose the price tier, counting cache reads and writes toward prompt length. The estimate includes reported cache reads, five-minute writes and one-hour writes. It excludes tool charges.

Claude runs in the foreground. Oracle’s Claude adapter does not implement background retrieval or web search. Token estimates and input budgets exclude the 4,000-token web search reserve. `--base-url`, `apiBaseUrl` and `ANTHROPIC_BASE_URL` can override the endpoint.

The older `claude-4.6-sonnet` alias keeps selecting `claude-sonnet-4-6`. Opus 4.1 retired August 5, 2026 and Sonnet 4.5 retired November 30, 2026. Oracle passes unknown explicit provider IDs through unchanged.
