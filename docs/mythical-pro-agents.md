---
title: Mythical Pro Agents
description: "The frontier 'Pro' model lineup Oracle speaks to — GPT-5.5 Pro, Gemini 3.1 Pro, Claude Opus, Deep Research — and when to reach for each."
---

The headline frontier models — the ones marked **Pro** — are slow, expensive, and gated behind separate consumer subscriptions or per-token bills. Oracle is the single CLI that talks to all of them with the same flags, the same session store, and the same bundling rules.

## The lineup

See the [current catalog](models.md) for verified IDs, prices, limits, and retirements.

| Model                     | Engine              | ID                                       | Role                           |
| ------------------------- | ------------------- | ---------------------------------------- | ------------------------------ |
| GPT-6.3 Astra             | API or ChatGPT Work | `gpt-6.3-astra` (default)                | Demanding review and reasoning |
| GPT-6.2 Sol               | API or ChatGPT Work | `gpt-6.2-sol`                            | Everyday work at lower cost    |
| Gemini 4 Carbon           | API                 | `gemini-4-carbon`                        | Complex reasoning              |
| Gemini 4 Neon / Hydrogen  | API                 | `gemini-4-neon` / `gemini-4-hydrogen`    | Faster Gemini work             |
| Gemini 3.1 Pro            | API or browser      | `gemini-3.1-pro`                         | Existing Gemini web features   |
| Claude Fable 5.2          | API                 | `claude-fable-5-2`                       | Demanding reasoning            |
| Claude Opus 5.5           | API                 | `claude-opus-5-5`                        | General Claude default         |
| Claude Sonnet / Haiku 5.5 | API                 | `claude-sonnet-5-5` / `claude-haiku-5-5` | Faster Claude work             |

Plus any **OpenRouter** id — e.g. `minimax/minimax-m2`, `openai/gpt-4o-mini`, `qwen/qwen-2.5-coder-32b-instruct` — when you set `OPENROUTER_API_KEY`.

## When to reach for which

### GPT-6.3 Astra (default)

Choose Astra for demanding architecture reviews and complex bugs. API reasoning effort defaults to medium; increase it with `--reasoning-effort max`. For Pro, use `--model gpt-6.2-astra --reasoning-mode pro` in API mode. Browser availability depends on the active Chat/Work surface.

```bash
oracle --engine browser --model gpt-6.3-astra \
  -p "Plan the auth migration end-to-end" \
  --file "src/auth/**" --file "docs/auth.md"
```

### Gemini 3.1 Pro

Free in browser mode if you're signed into `gemini.google.com` in Chrome. Also the path for **YouTube transcript analysis** (`--youtube`) and **image generation/edit** (`--generate-image`, `--edit-image`).

```bash
oracle --engine browser --model gemini-3.1-pro \
  --prompt "a minimalist eye-of-providence logo, vector" \
  --generate-image out.png --aspect 1:1
```

### Claude Opus 5.5

API-only. Best at sustained reasoning over a single tightly-scoped problem; lower hallucination rate on tricky code than Pro GPT models in our experience. Use when the task is "reason carefully" rather than "write a lot."

```bash
oracle -p "Audit this state machine for unreachable transitions" \
  --model claude-opus-5-5 --file "src/state/**"
```

### Multi-model triangulation

When the answer matters, ask three:

```bash
oracle -p "Will this migration corrupt user data under concurrent writes?" \
  --models gpt-6.3-astra,gemini-4-carbon,claude-opus-5-5 \
  --file "migrations/0042_user_schema.sql" \
  --file "src/db/**"
```

Oracle aggregates per-model cost in the run summary. See [Multi-model](multimodel.md).

## Deep Research (browser only)

Browser mode can flip ChatGPT into Deep Research mode for cited reports:

```bash
oracle --engine browser --model gpt-6.3-astra \
  --browser-research deep \
  -p "Survey approaches for embedded vector search in a Rust app, with citations"
```

The captured report lands at `~/.oracle/sessions/<id>/artifacts/deep-research-report.md`. Deep Research can run for an hour or more — Oracle stores the session and reattaches.

## Thinking time

Pro / Thinking models in browser mode accept a `--browser-thinking-time` knob:

| Level        | What it maps to in ChatGPT                          |
| ------------ | --------------------------------------------------- |
| `light`      | Instant / Quick                                     |
| `standard`   | Medium / Standard                                   |
| `extended`   | High / Pro Extended / Thinking Extended             |
| `extra-high` | Extra High (GPT-5.6 Sol non-Pro max)                |
| `heavy`      | Matching Heavy row; otherwise keep the current tier |

```bash
oracle --engine browser --model gpt-6.3-astra \
  --browser-thinking-time extended \
  -p "Refactor this hot path" --file "src/render/**"
```

## Pricing notes (rough heuristics, not contracts)

- **GPT-5.x Pro** (API): tokens cost meaningfully more than non-Pro. Watch the run summary.
- **GPT-5.x Pro** (browser): "free" with ChatGPT Pro / Plus subscription, but slow.
- **Gemini 3.1 Pro / 3.5 Flash / 3.1 Flash-Lite** (browser): available through a signed-in Google account, subject to account access.
- **Claude Opus 5.5**: per-token API only.
- **OpenRouter ids**: pricing varies wildly per provider; always preview with `--dry-run summary`.

`--files-report` plus `--dry-run summary` is the right reflex before any Pro run on a large bundle. Token counts ≠ dollars, but they're a close-enough proxy.

## Engine compatibility

| Capability                 | API               | Browser (ChatGPT)    | Browser (Gemini) |
| -------------------------- | ----------------- | -------------------- | ---------------- |
| GPT-5.x family             | ✅                | ✅                   | —                |
| Gemini 3.1 Pro / Flash     | ✅                | —                    | ✅               |
| Claude Sonnet / Opus       | ✅                | —                    | —                |
| OpenRouter ids             | ✅                | —                    | —                |
| Multi-model in one run     | ✅                | —                    | —                |
| Followup / lineage         | ✅ (OpenAI/Azure) | partial (multi-turn) | —                |
| Image generation           | —                 | ✅                   | ✅               |
| YouTube analysis           | —                 | —                    | ✅               |
| Deep Research              | —                 | ✅                   | —                |
| `--render --copy` fallback | ✅                | ✅                   | ✅               |

See provider-specific docs for the gory details: [OpenAI / Azure / OpenRouter](openai-endpoints.md), [Gemini](gemini.md), [Anthropic](anthropic.md), [Grok](grok.md).
