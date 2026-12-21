---
title: Choosing a model
description: "Compare API and browser access, choose an effort level, and estimate the size of a review."
---

## The lineup

Use the [model catalog](models.md) to check which model an alias selects, its input budget, and current API prices. Pin an explicit ID for a repeatable comparison across releases. Browser availability depends on the provider, account, and active page.

## When to use each engine

- **API** supports multiple providers in one command, including OpenAI, Claude, Gemini, Grok, and OpenRouter. Choose it for automated reviews and comparisons.
- **ChatGPT in Chrome** supports interactive sign-in, Deep Research, and model selection through the current Chat or Work picker. Choose a model your account can select on that surface.
- **Gemini in the browser** uses the signed-in Google account. See [Gemini](gemini.md) for browser model IDs, YouTube analysis, and image generation.

### Compare model answers

Give each model the same question and the code needed to check it. Use `--allow-partial` if a single successful answer is enough.

```bash
oracle --models latest,gemini,claude --allow-partial \
  -p "Can concurrent writes corrupt data during this migration?" \
  --file "migrations/*.sql" --file "src/db/**"
```

[Multi-model runs](multimodel.md) explains how to find each answer, provider errors, and per-model usage.

## Deep Research (browser only)

For a cited report, start a ChatGPT browser session with Deep Research enabled.

```bash
oracle --engine browser --browser-manual-login --browser-research deep \
  -p "Survey embedded vector search options for a Rust app, with citations"
```

The captured report is saved under `~/.oracle/sessions/<id>/artifacts/deep-research-report.md`. Use the [session ID](sessions.md) to reattach.

## Thinking time

Use `--browser-thinking-time` for ChatGPT and `--reasoning-effort` for API models that support it. The available levels depend on the model. Check [browser mode](browser-mode.md) and the [catalog](models.md) before choosing Pro or Max.

## Pricing

Preview the selected files and token count before sending a large request.

```bash
oracle --engine api --dry-run summary --files-report \
  -p "Review the migration for race conditions" --file "src/db/**"
```

The estimate covers the input. Actual charges also depend on the answer, cache use, pricing tier, and tools. Browser access is subject to the account's plan and usage limits.

See the provider guides for [OpenAI and Azure](openai-endpoints.md), [Gemini](gemini.md), [Anthropic](anthropic.md), [Grok](grok.md), and [OpenRouter](openrouter.md).
