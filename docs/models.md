# Current model catalog

Oracle API mode and `latest` default to **GPT-6.3 Astra** (`gpt-6.3-astra`), verified against OpenAI's documentation and live catalog on December 12, 2026. The API aliases `claude` and `opus` select **Claude Opus 5.6**, `sonnet` selects **Claude Sonnet 5.6**, and `gemini` selects **Gemini 4 Carbon**. Explicit IDs keep their selected version. Unknown provider IDs pass through.

| API model                              | Oracle input budget | Maximum output |                          USD / million input / output tokens |
| -------------------------------------- | ------------------: | -------------: | -----------------------------------------------------------: |
| `gpt-6.3-astra`                        |             272,000 |        128,000 |                                                       8 / 40 |
| `gpt-6.2-astra`                        |             272,000 |        128,000 |                                                       8 / 40 |
| `gpt-6.2-sol`                          |             272,000 |        128,000 |                                                       2 / 10 |
| `gpt-6-astra`                          |             272,000 |        128,000 |                                                      10 / 50 |
| `gpt-6.1-sol`, `gpt-6-sol`             |             272,000 |        128,000 |                                                       2 / 10 |
| `gpt-6.1-terra`                        |             272,000 |        128,000 |                                                        1 / 5 |
| `gpt-6-luna`                           |             272,000 |        128,000 |                                                  0.10 / 0.50 |
| `gpt-5.6-sol` (`gpt-5.6` alias)        |             272,000 |        128,000 |                                                       5 / 30 |
| `gpt-5.6-terra`                        |             272,000 |        128,000 |                                                       2 / 12 |
| `gpt-5.6-luna`                         |             272,000 |        128,000 |                                                  0.20 / 1.20 |
| `claude-fable-5-2`                     |           1,000,000 |        128,000 |                                                       8 / 40 |
| `claude-opus-5-6`                      |           1,000,000 |        128,000 |                                                       4 / 20 |
| `claude-sonnet-5-6`                    |           1,000,000 |        128,000 |                                                       2 / 10 |
| `claude-opus-5-5`                      |           1,000,000 |        128,000 |                                                       4 / 20 |
| `claude-sonnet-5-5`                    |           1,000,000 |        128,000 |                                                       2 / 10 |
| `claude-haiku-5-5`                     |             100,000 |        128,000 |              0.10 / 0.50 up to 100K input, 0.50 / 2.50 above |
| `gemini-4-carbon`                      |             983,040 |         65,536 |                                                       4 / 20 |
| `gemini-4-neon`                        |             983,040 |         65,536 |                                                       3 / 15 |
| `gemini-4-hydrogen`                    |             983,040 |         65,536 |                                                  1.50 / 7.50 |
| `gemini-3.8-flash`, `gemini-3.6-flash` |           1,048,576 |         65,536 | 0.75 / 3.75 through December 31, 2026; 1.50 / 7.50 afterward |
| `gemini-3.5-flash-lite`                |           1,048,576 |         65,536 |                                                  0.30 / 2.50 |

The current GPT models have a 1,050,000-token context and 922,000-token maximum input. Oracle deliberately stays at the 272K base-price boundary: longer prompts double input rates and multiply output rates by 1.5. Gemini 4 shares a 1,048,576-token window between input and output; Oracle reserves the synchronous output limit. Long-decode output is not implemented. `--max-input` can override budgets, so estimates are not quotes for higher tiers. Live estimates include reported GPT-6.3 Astra cache reads ($0.40) and default 30-minute writes ($10) per million tokens, but not search or other tool charges.

GPT-6 models support `--reasoning-effort low|medium|high|xhigh|max`. `none` is rejected before dispatch. GPT-6.3 Astra uses standard reasoning only; for Pro use `--model gpt-6.2-astra --reasoning-mode pro`. New GPT catalog entries use `medium`; the existing GPT-6 Astra entry retains its `xhigh` preference. Gemini uses its provider-default thinking settings.

[Claude 5](anthropic.md) supports the same five effort levels. Opus and Sonnet 5.6 always use adaptive thinking and default to `medium` effort. Opus 5.5 and Haiku 5.5 also default to `medium`. Fable 5.2 and Sonnet 5.5 default to `high`. Oracle rejects OpenAI reasoning modes for Claude.

Haiku 5.5 has a 1M-token context window. Oracle defaults to 100,000 input tokens to avoid the higher price tier. You can raise the budget with `--max-input`. Above 100,000 input tokens, including cache reads and writes, Oracle applies the higher rates to the entire request, including output. Reported cache reads cost 5% of input on Opus and Sonnet 5.6 and 5.5, 2.5% on Fable 5.2 and 10% on Haiku 5.5. Five-minute and one-hour writes cost 1.25× and 2× the applicable input rate.

## Compatibility and retirement

Older served IDs remain available. `claude-4.6-sonnet` still selects `claude-sonnet-4-6` (now a 1M input model), while `sonnet`, `opus`, `haiku`, and `fable` select the current corresponding Claude 5 model. Explicit unknown Claude and Gemini API IDs are no longer silently mapped to an older family.

- `claude-4.1-opus` retired August 5, 2026; Oracle rejects it before dispatch. Choose `claude-opus-5-6`. Sonnet 4.5 retired November 30, 2026.
- `gemini-3-pro-preview` retired March 9, 2026. Oracle's legacy `gemini-3-pro` alias now selects the still-served `gemini-3.1-pro-preview`; the `gemini-3.1-pro` alias is unchanged.
- `gemini-4-argon` is deprecated. Google will redirect its API to Carbon on December 15, 2026; choose Carbon explicitly. This API catalog entry does not enable an Argon browser route.
- Google already redirects `gemini-3.5-flash` to `gemini-3.6-flash`; Oracle preserves the served ID and uses the replacement's rates.
- `gpt-5-pro` is deprecated and shuts down December 11, 2026. `gpt-5.1` shuts down April 1, 2027. GPT-5.6 Sol/Terra removal from the consumer picker does not retire their API IDs.

## Browser model evidence

Oracle recognizes GPT-6.3 Astra, GPT-6.2 Astra/Sol, GPT-6.1 Sol/Terra, and GPT-6 Luna in ChatGPT Work. Oracle matches their full public names, verifies the version and family independently from effort, and never accepts another family as a substitute. On a Chat surface that lacks the requested Work model, switch to Work yourself or use API mode. `--browser-model-strategy strict` also rejects missing label evidence. The existing GPT-6 and legacy picker fixtures remain supported.

`--browser-thinking-time max` selects the public Max tier. Max and Pro requests require confirmed effort evidence. Ultra is a distinct multi-agent feature and has no Oracle alias.

Gemini's API IDs do not specify its private web routing headers. New Gemini 4 and later Flash IDs are API-only until that web route is independently verified; Oracle rejects them in web mode rather than substituting a different model. Existing Gemini web models and `--no-gemini-fallback` retain their behavior.

## Official sources

- OpenAI: [models](https://developers.openai.com/api/docs/models), [pricing](https://developers.openai.com/api/docs/pricing), [reasoning](https://developers.openai.com/api/docs/guides/reasoning), [deprecations](https://developers.openai.com/api/docs/deprecations), and authenticated `GET https://api.openai.com/v1/models`.
- ChatGPT: [models and effort](https://learn.chatgpt.com/docs/models), [GPT-6.2 availability](https://learn.chatgpt.com/docs/whats-new/gpt-62-astra-sol).
- Anthropic: [models](https://platform.claude.com/docs/en/models/overview), [effort](https://platform.claude.com/docs/en/build-with-claude/effort), [pricing](https://platform.claude.com/docs/en/about-claude/pricing), [deprecations](https://platform.claude.com/docs/en/about-claude/model-deprecations), and authenticated `GET https://api.anthropic.com/v1/models`.
- Google: [models](https://ai.google.dev/gemini-api/docs/models), each linked model's token/capability specification, [pricing](https://ai.google.dev/gemini-api/docs/pricing), and [deprecations](https://ai.google.dev/gemini-api/docs/deprecations). Model availability varies by key and region.
