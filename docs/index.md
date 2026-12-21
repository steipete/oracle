---
title: Overview
permalink: /
description: "Select files, preview the prompt, and ask a model to review your code. Oracle saves the answer so you can replay it or ask a followup."
---

## Try it

After [installing Oracle](install.md), run this in a project with a `src` directory. The first command prints the numbered files and prompt locally.

```bash
oracle --render -p "Review the storage layer for schema drift" --file "src/**/*.ts"
```

To send the bundle, choose a signed-in browser or configure [API keys](install.md#api-keys-optional) for each provider.

```bash
# Sign in to ChatGPT with a separate Chrome profile.
oracle --engine browser --browser-manual-login \
  -p "Review the storage layer for schema drift" --file "src/**/*.ts"

# Compare three API responses to the same question.
oracle --models latest,gemini,claude \
  -p "Review the storage layer for schema drift" --file "src/**/*.ts"
```

## Review a session

`oracle status --hours 72` lists recent sessions. Replace `<id>` with the ID of a saved run to replay the answer or continue a supported conversation.

```bash
oracle session <id> --render
oracle --followup <id> -p "Does the migration handle existing rows?" --file "migrations/*.sql"
```

## Guides

- [Quickstart](quickstart.md) covers file filters, token estimates, sign-in, and provider checks.
- [Choosing a model](mythical-pro-agents.md) explains the tradeoffs. The [model catalog](models.md) lists current IDs, prices, and limits.
- [Browser mode](browser-mode.md) covers Chrome profiles, remote browsers, and Deep Research.
- [Multi-model runs](multimodel.md) explains how to keep successful answers if one provider fails.
- [Sessions](sessions.md) and [followups](followup.md) cover reattachment and conversation history.
- [Coding agents](agents.md) and [MCP](mcp.md) explain how to connect your editor or agent.

## Project

Oracle is available under the MIT license. See the [source](https://github.com/steipete/oracle) and [changelog](https://github.com/steipete/oracle/blob/main/CHANGELOG.md). Oracle is independent of OpenAI, Google, and Anthropic.
