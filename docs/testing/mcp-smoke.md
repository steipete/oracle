# Test the MCP server

Run these checks from the repository root with Node 24 or 26. Use an isolated Oracle home to keep test sessions separate from your own runs.

## Local checks

After `pnpm install --frozen-lockfile`, run the following commands.

```bash
pnpm build
pnpm test:mcp:unit
node scripts/mcp-lifecycle-proof.mjs
```

The lifecycle check starts the built server and CLI against a local API fixture. It checks that a timeout or cancelled waiter leaves the worker running, a new client can read the completed session and the provider receives one request.

## Check a client configuration

The `oracle-local` entry in `config/mcporter.json` starts the built server. Run `pnpm test:mcp:mcporter` to list the schema and request one session. The list can be empty on a fresh install.

In a configured MCP client, call `consult` with the following input.

```json
{ "prompt": "Check the preview", "engine": "browser", "dryRun": true }
```

Confirm that the response reports `status: "dry-run"` and shows the browser control plan. Repeat with `"engine": "api"` and check the token estimate. Neither preview creates a session or submits a prompt.

## Live checks

For a provider test, configure the corresponding API key or sign in to the test browser profile. Remove `dryRun` and use a short synthetic prompt. This can incur charges. For a detached run, set `waitForCompletion` to `false` and pass the returned `sessionId` to `wait` as `id`. Compare the final answer with `oracle session <id>`.

See [MCP setup](../mcp.md) for client configuration, tool inputs and resource URIs.
