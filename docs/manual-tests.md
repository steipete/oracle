# Manual Test Suite (Browser Mode + Live API)

These checks validate the real Chrome automation path and the optional live
Responses API smoke suite. Run the browser steps whenever you touch Chrome
automation (lifecycle, cookie sync, prompt injection, Markdown capture, etc.),
and run the live API suite before shipping major transport changes.

## Model-catalog proof without signed-in browsers

For catalog-only updates, run `pnpm vitest run tests/oracle/current-models.test.ts tests/cli/runOracle/runOracle.current-models.test.ts tests/browser/modelSelection.test.ts tests/browser/thinkingTime.test.ts`. These use synthetic inputs and DOM fixtures. A bounded API smoke sends one short synthetic request each to the changed OpenAI, Claude, and Gemini defaults; record only model ID, result, and token usage. Do not run the signed-in browser suite for that task.

## Prerequisites

- macOS with Chrome installed (default profile signed in to ChatGPT Pro).
- Node 24+ and `pnpm install` already completed.
- Headful display access (no `--browser-headless`).
- When debugging, add `--browser-keep-browser` so Chrome stays open after Oracle exits, then connect with `pnpm exec tsx scripts/browser-tools.ts ...` (screenshot, eval, DOM picker, etc.).
- Ensure no Chrome instances are force-terminated mid-run; let Oracle clean up once you’re done capturing state.
- Clipboard checks (`browser-tools.ts eval "navigator.clipboard.readText()"`) trigger a permission dialog in Chrome—approve it for debugging, but remember that we can’t rely on readText in unattended runs.

## Test Cases

### Assistant response recovery (no login)

Run `pnpm build && node scripts/assistant-runtime-proof.mjs` with Chrome installed (`CHROME_PATH` can select Chromium on Linux). The built CLI exercises stale-answer replacement, delayed recheck recovery, and expired-session errors through both local and remote Chrome runners. Each synthetic consultation submits exactly once and records the expected completed or error session. Use `--captures <directory>` to retain CLI output. These disposable profiles and local pages do not establish signed-in provider behavior.

### Recovered tab retirement

Run `pnpm build && node scripts/recovery-retirement-proof.mjs` for built-CLI harvests against isolated Chrome. The synthetic matrix checks full-answer persistence before owned-tab retirement and preservation of a peer, borrowed/kept targets, active controllers, and the current generation stop control.

For signed-in proof, run a Pro consultation with a short response timeout and automatic reattach disabled, then let the controller exit. Confirm the tab remains available, reattach after completion, and verify the complete answer is saved before only that owned target closes. Use `ORACLE_NO_DETACH=1` when exercising the foreground controller. Never click **Answer now**.

### Attachment evidence and single-send regression (no login)

Run `pnpm build && node scripts/attachment-send-proof.mjs` with Chrome installed (`CHROME_PATH` can select Chromium on Linux). This uses a disposable profile and a controlled local page, not a signed-in consultation. It exercises local and remote three-file uploads, a filename-less JPEG with a consumed FileList, sidebar-count rejection, byte integrity, delayed commitment, exact-button keyboard activation for attachment sends, and offscreen button recovery. Each send must produce exactly one trusted button activation, zero editor-Enter submissions, and one committed turn. The Linux Chrome CI job runs it too.

The disposable profile and fixtures live in a temporary, non-hidden directory under your home directory and are removed afterward. This lets Snap Chromium read the same files as Node instead of looking in its private `/tmp`. An optional directory argument retains the fixtures for manual testing; that directory must also be readable by the selected browser.

The attachment proof also holds composer upload progress active for longer than three seconds inside a non-editable attachment widget nested in a rich-text editor, verifies completion and send both refuse it without input, then clears it and verifies one successful send despite unrelated page progress. Readiness uses explicit loading/busy state and native/ARIA progress controls; filenames and status prose alone cannot establish an active transfer.

### Browser artifact export

For browser file export, run `pnpm build && node scripts/artifact-export-proof.mjs`. It uses the actual CLI and isolated Chrome with synthetic sandbox-download responses, checking answer-only defaults, opt-in binary exports, collision preservation, recorded hashes, and copy-failure warnings. This does not establish current signed-in ChatGPT download or authentication behavior.

### Signed-in attachment / Work-mode guard

Before the signed-in smoke, run `pnpm build && node scripts/attachment-cli-proof.mjs` for the actual CLI against isolated local and remote Chrome fixtures. It checks per-file bytes, filename-less image evidence, upload progress, final focus/readiness, canonical conversation identity, Work refusal, missing exact send controls, and single submission. Optional `--baseline-cli <path>` demonstrates the older CLI sending after a project-context switch. These synthetic pages do not establish current signed-in ChatGPT behavior.

Run this after changing attachment-menu activation or Chat/Work detection. Use a signed-in persistent profile, one small attachment, and `--browser-keep-browser`; do not use **Answer now** to complete the response.

1. Record the newest sidebar Chat and Work entries, then start an attachment consultation from the Chat landing page.
2. Verify the prompt becomes a committed user turn in an ordinary `/c/<id>` Chat conversation. A project rewrite such as `/c/<id>` to `/g/<project>/.../c/<id>` is allowed only when the conversation id is unchanged. A delayed Work/conversation navigation or switch between non-conversation landing/project paths injected after upload readiness but before final dispatch must fail without keyboard or mouse send events; query, hash, and trailing-slash-only rewrites remain allowed.
3. Verify no new Work task was created, the session records `promptSubmitted=true`, and the attachment appears in the committed user turn.
4. Repeat from an already selected Work composer. Oracle must fail before file assignment or prompt submission with an attachment Work-mode error.
5. For image generation, also require terminal completion and decode the downloaded image from the configured output path; `running`, a visible upload, or an enabled send button is not completion evidence.

### Quick browser port smoke

- `pnpm test:browser` — launches headful Chrome and checks the DevTools endpoint is reachable. Set `ORACLE_BROWSER_PORT` (or `ORACLE_BROWSER_DEBUG_PORT`) to reuse a fixed port when you’ve already opened a firewall rule.

### Gemini browser mode (Gemini web / cookies)

Run this whenever you touch the Gemini web client or the `--generate-image` / `--edit-image` plumbing.

Prereqs:

- Chrome profile is signed into `gemini.google.com`.

1. Generate an image:
   `pnpm run oracle -- --engine browser --model gemini-3-pro --prompt "a cute robot holding a banana" --generate-image /tmp/gemini-gen.jpg --aspect 1:1 --wait --verbose`
   - Confirm the output file exists and is a real image (`file /tmp/gemini-gen.jpg`).
2. Edit an image:
   `pnpm run oracle -- --engine browser --model gemini-3-pro --prompt "add sunglasses" --edit-image /tmp/gemini-gen.jpg --output /tmp/gemini-edit.jpg --wait --verbose`
   - Confirm `/tmp/gemini-edit.jpg` exists.

### Multi-Model CLI fan-out

Run this whenever you touch the session store, CLI session views, or TUI wiring for multi-model runs.

1. Kick off an API multi-run:
   `pnpm run oracle -- --models "gpt-5.1-pro,gemini-3-pro" --prompt "Compare the moon & sun."`
   - Expect stdout to print sequential sections, one per model (`[gpt-5.1-pro] …` followed by `[gemini-3-pro] …`). No interleaved tokens.
2. Capture the session ID from the summary line. Run `oracle session --status --model gpt-5.1-pro`.
   - Table should collapse to sessions that include GPT-5.1 Pro and show status icons (✓/⌛/✖) per model.
3. Inspect detailed logs: `oracle session <id>`
   - The metadata header now includes a `Models:` block with one line per model plus token counts.
   - When prompted, pick `View gemini-3-pro log` and confirm only that model’s stream renders. Refresh should keep completed models intact even if others still run.
4. Model filter path: `oracle session <id> --model gemini-3-pro`
   - Attach mode should error if that model is missing (double-check by filtering for a bogus model), otherwise it should render the prompt + single-model log only.

### Write-output export (API)

Run this when touching session serialization, file IO helpers, or CLI flag plumbing.

1. `ORACLE_LIVE_TEST=1 OPENAI_API_KEY=<real key> pnpm vitest run tests/live/write-output-live.test.ts --runInBand`
   - Expect the test to create a temp `write-output-live.md` file containing `write-output e2e`.
2. Manual spot-check: `oracle --prompt "answer file smoke" --write-output /tmp/out.md --wait`
   - Confirm `/tmp/out.md` exists with the answer text and a trailing newline.
3. Multi-model spot-check: `oracle --models "gpt-5.1-pro,gemini-3-pro" --prompt "two files" --write-output /tmp/out.md --wait`
   - Confirm `/tmp/out.gpt-5.1-pro.md` and `/tmp/out.gemini-3-pro.md` exist with distinct content.

### CLI guardrails and perf traces

Run this when touching top-level CLI startup, option parsing, signal handling, or trace output.

1. Missing prompt:
   `pnpm run oracle -- --engine api`
   - Expect help plus a nonzero exit code.
2. Preview conflict:
   `pnpm run oracle -- --dry-run summary --render --prompt "conflict"`
   - Expect a clear conflict error and nonzero exit.
3. Perf trace:
   `pnpm run oracle -- --perf-trace --perf-trace-path /tmp/oracle-perf.json --dry-run summary --prompt "trace smoke"`
   - Confirm the JSON contains `cli-module-ready`, `root-command-start`, `first-output`, and `exit`, and prompt/key-like argv values are redacted.

### Thinking effort evidence

`node scripts/effort-readiness-proof.mjs` also checks persisted and displayed effort evidence for switched, already-selected, unverified best-effort, and refused strict selections. Its bridge case runs both built CLI processes against isolated Chrome and verifies structured effort evidence survives without host PID/profile fields. The page is synthetic; fresh signed-in selection and backend effort remain separate checks.

### Lightweight Browser CLI (manual exploration)

Before running any agent-driven debugging, you can rely on the TypeScript CLI in `scripts/browser-tools.ts`:

```bash
# Show help / available commands
pnpm tsx scripts/browser-tools.ts --help

# Launch Chrome with your normal profile so you stay logged in
pnpm tsx scripts/browser-tools.ts start --profile

# Drive the active tab
pnpm tsx scripts/browser-tools.ts nav https://example.com
pnpm tsx scripts/browser-tools.ts eval 'document.title'
pnpm tsx scripts/browser-tools.ts screenshot
pnpm tsx scripts/browser-tools.ts pick "Select checkout button"
pnpm tsx scripts/browser-tools.ts cookies
pnpm tsx scripts/browser-tools.ts inspect   # show DevTools-enabled Chrome PIDs/ports/tabs
pnpm tsx scripts/browser-tools.ts kill --all --force   # tear down straggler DevTools sessions
```

This mirrors Mario Zechner’s “What if you don’t need MCP?” technique and is handy when you just need a few quick interactions without spinning up additional tooling.

Debug note: when you have a live ChatGPT tab open under a DevTools port and need a quick DOM dump of the last assistant turn, run `pnpm tsx scripts/debug/extract-chatgpt-response.ts <port>`.

1. **Prompt Submission & Model Switching**
   - With Chrome signed in and cookie sync enabled, run
     ```bash
     pnpm run oracle -- --engine browser --browser-cookie-sync --model gpt-5.5 \
       --prompt "Line 1\nLine 2\nLine 3"
     ```
   - Observe logs for:
     - `Prompt textarea ready (xxx chars queued)` (twice: initial + after model switch).
     - `Model picker: ... Thinking ...` or the current GPT-5.5 picker label.
     - `Clicked send button` (or Enter fallback).
   - In the attached Chrome window, verify the multi-line prompt appears exactly as sent.

2. **Markdown Capture**
   - Prompt:
     ```bash
     pnpm run oracle -- --engine browser --browser-cookie-sync --model gpt-5.5 \
       --prompt "Produce a short bullet list with code fencing."
     ```
   - Expected CLI output:
     - `Answer:` section containing bullet list with Markdown preserved (e.g., `- item`, fenced code).
     - Session log (`oracle session <id>`) should show the assistant markdown (confirm via `grep -n '```' ~/.oracle/sessions/<id>/output.log`).

3. **Stop Button Handling**

- Start a long prompt (`"Write a detailed essay about browsers"`) and once ChatGPT responds, manually click “Stop generating” inside Chrome.
- Oracle should detect the assistant message (partial) and still store the markdown.

4. **Override Flag**

- Run with `--browser-allow-cookie-errors` while intentionally breaking bindings.
- Confirm log shows `Cookie sync failed (continuing with override)` and the run proceeds headless/logged-out.
- Remember: the browser composer now pastes only the user prompt (plus any inline file blocks). If you see the default “You are Oracle…” text or other system-prefixed content in the ChatGPT composer, something regressed in `assembleBrowserPrompt` and you should stop and file a bug.
- Heartbeats: Browser runs emit `--heartbeat` status while waiting. Long Thinking/Pro runs should show `[browser] ChatGPT thinking ...` or `[browser] Waiting for ChatGPT response ...`; the log must not include reasoning text from the side panel.

### Service admission and cancellation

For service admission and cancellation, run `pnpm build && node scripts/serve-queue-proof.mjs`. It drives the built service and CLI clients against real isolated Chrome with synthetic pages: default 409, host-cap clamping, FIFO waiting, 503 overflow, queued/active cancellation, and distinct host sessions. Additional compiled integration runs cover lease/profile-lock waits, borrowed targets, delayed CDP replies, Chrome acquisition, and temporary-launch cleanup. `--baseline-cli <path>` uses an older client for one queued completion. This does not prove signed-in ChatGPT behavior or backend generation cancellation.

## Post-Run Validation

- `oracle session <id>` should replay the transcript with markdown.
- `~/.oracle/sessions/<id>/meta.json` must include `browser.config` metadata (model label, cookie settings) and `browser.runtime` (PID/port).

Document results (pass/fail, session IDs) in PR descriptions so reviewers can audit real-world behavior.

## Recent Smoke Runs

- 2025-11-18 — API gpt-5.1 (`api-smoke-give-two-words`): returned “blue sky” in 2.5s.
- 2025-11-18 — API gpt-5.1-pro (`api-smoke-pro-three-words`): completed in 3m08s with “Fast API verification”.
- 2025-11-18 — Browser gpt-5.1 Instant (`browser-smoke-instant-two-words`): completed in ~10s; replied with a clarification prompt.
- 2025-11-18 — Browser gpt-5.1-pro (`browser-smoke-pro-three-words`): completed in ~1m33s; response noted “Search tool used.”.
- 2025-11-18 (rerun) — API gpt-5.1 (`api-smoke-give-two-words`): reconfirmed OK; same answer + cost bracket.
- 2025-11-18 (rerun) — Browser gpt-5.1-pro (`browser-smoke-pro-three-words`): reconfirmed OK; included heartbeat progress and search tool note.
- 2025-11-20 — Browser gpt-5.1 via `oracle serve` (remote host on same Mac): fetched https://example.com; title “Example Domain”; first sentence “This domain is for use in documentation examples without needing permission.” (ran via tmux sessions `oracle-serve` and `oracle-client`).

## Browser Regression Checklist (manual)

Run these four smoke tests whenever we touch browser automation:

1. **GPT-5.5 simple prompt**
   `pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5 --prompt "Give me two short markdown bullet points about tables"`
   Expect two markdown bullets, no files/search referenced. Note the session ID (e.g., `give-me-two-short-markdown`).

2. **GPT-5.5 simple prompt**
   `pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5 --prompt "List two reasons Markdown is handy"`
   Confirm the answer arrives (and only once) even if it takes ~2–3 minutes.

2b. **GPT-5.5 Instant smoke**
`pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5-instant --prompt "Give me two short markdown bullet points about tables"`
Expect a near-instant response (no Thinking spinner) and confirm the composer pill shows the "Instant" row, not "Thinking 5.5" or "Pro". Run after any change to the 5.5 picker tokens.

2c. **GPT-5.5 Pro effort through the unified picker**
`pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5-pro --write-output response.txt --prompt "Say Hi!"`
Confirm the logs report a verified GPT-5.5 model followed by `Thinking time: Pro`, and `response.txt` contains the captured answer. Exercise both a tab starting on another model and a retained tab where GPT-5.5 is already selected. Never click ChatGPT's "Answer now" shortcut while the Pro response is thinking.

2d. **GPT-6 radio with Pro effort and legacy Latest compatibility**
`pnpm run oracle -- --engine browser --browser-manual-login --model gpt-6-pro --prompt "Reply exactly CHECK_GPT6_PRO_OK."`
On an account whose model radio reads `GPT-6`, confirm the logs report `Model picker: GPT-6` followed by `Thinking time: Pro` before prompt submission. Before this fix, selection stops with `Unable to find model option matching "Latest"` even though `GPT-6` is listed among the available options. Exercise both an already-selected GPT-6 radio with a version-less `Pro` composer pill and a tab starting on GPT-5.6 Sol. Existing `Latest`, Japanese `最新`, and Korean `최신` radios must remain supported when GPT-6 is absent.

Repeat with `--browser-model-strategy select --model latest --browser-thinking-time pro`. Confirm the browser opens and Oracle verifies GPT-6.3 Astra and Pro before submission. If the picker cannot confirm Pro, Oracle must stop before sending. Repeat with `--browser-thinking-time high` and verify GPT-6.3 Astra, never 6.2 or a generic GPT-6 label. Never click "Answer now".

3. **GPT-5.5 + attachment**
   Prepare `/tmp/browser-md.txt` with a short note, then run
   `pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5 --prompt "Summarize the key idea from the attached note" --file /tmp/browser-md.txt`
   Ensure upload logs show “Attachment queued” and the answer references the file contents explicitly.

3b. **GPT-5.5 + multi-file ZIP**
Create `/tmp/oracle-zip-smoke/src/one.txt` and `/tmp/oracle-zip-smoke/src/two.txt` with distinct sentinel text, then run
`pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5 --browser-attachments always --browser-bundle-format zip --prompt "Extract the attached bundle, report both relative paths, and quote each sentinel." --file /tmp/oracle-zip-smoke/src`
Confirm Oracle uploads one `attachments-bundle.zip`, the submitted composer text includes the extraction instruction, and the answer reports both paths and sentinels from the extracted tree.

4. **GPT-5.5 + attachment (verbose)**
   Prepare `/tmp/browser-report.txt` with faux metrics, then run
   `pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5 --prompt "Use the attachment to report current CPU and memory figures" --file /tmp/browser-report.txt --verbose`
   Verify verbose logs show attachment upload and the final answer matches the file data.

5. **Deep Research smoke**
   `pnpm run oracle -- --engine browser --browser-manual-login --browser-research deep --prompt "Research one current public source about WebGPU browser support and cite it"`
   Confirm the logs show Deep Research activation/progress and the final report includes citations or source links. Do not use connected apps or private data.

6. **Multi-turn browser consult smoke**
   `pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5-pro --browser-thinking-time extended --prompt "Give one architectural recommendation for a tiny CLI cache." --browser-follow-up "Challenge your previous recommendation with one concrete failure mode." --browser-follow-up "Now return the final recommendation in one sentence, starting with CHECK_MULTI_TURN_OK."`
   Confirm the output contains all captured turns, includes `CHECK_MULTI_TURN_OK`, and the saved `transcript.md` records both follow-up prompts.

7. **Multi-turn value check**
   Run the same initial prompt once without follow-ups and once with the challenge/final-decision follow-ups above. In the PR notes, record concrete differences such as extra failure modes, sharper rollback steps, or test cases. Do not claim a fixed quality percentage.

8. **Auto-archive smoke**
   `pnpm run oracle -- --engine browser --browser-manual-login --model gpt-5.5-pro --browser-thinking-time extended --browser-archive always --prompt "Reply exactly CHECK_ARCHIVE_OK."`
   Confirm the output contains `CHECK_ARCHIVE_OK`, `oracle session <id> --render` still shows the transcript, and ChatGPT shows the conversation under archived chats rather than the active sidebar. Also confirm a default `--browser-archive auto` run with Deep Research or follow-ups is not archived.

Record session IDs and outcomes in the PR description (pass/fail, notable delays). This ensures reviewers can audit real runs.

### Remote Chrome smoke test (CDP)

Run this whenever you touch CDP connection logic (remote chrome lifecycle, attachment transfer) or before executing remote sessions in CI.

1. Launch a throwaway Chrome instance with remote debugging enabled (adjust the path per OS):
   ```bash
   REMOTE_PROFILE=/tmp/oracle-remote-test-profile
   rm -rf "$REMOTE_PROFILE"
   "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome" \
     --headless=new \
     --disable-gpu \
     --remote-debugging-port=9333 \
     --remote-allow-origins=* \
     --user-data-dir="$REMOTE_PROFILE" \
     >/tmp/oracle-remote-chrome.log 2>&1 &
   export REMOTE_CHROME_PID=$!
   sleep 3
   ```
2. Run the helper to verify CDP connectivity:
   ```bash
   pnpm tsx scripts/test-remote-chrome.ts localhost 9333
   ```
   Expect ✓ logs for connection, protocol info, navigation to https://chatgpt.com/, and the final “POC successful!” line.
3. Tear down the temporary browser:
   ```bash
   kill "$REMOTE_CHROME_PID"
   rm -rf "$REMOTE_PROFILE"
   ```
   Use `pkill -f oracle-remote-test-profile` if Chrome refuses to exit cleanly.

Capture the pass/fail result (include the helper’s log snippet) in your PR description alongside other manual browser tests.

### Attach-running smoke test

Run this whenever you touch the local attach path (`--browser-attach-running`) or the direct browser websocket bootstrap.

1. Start or reuse a local signed-in Chrome with DevTools access available. If you want an explicit local endpoint, launch Chrome with `--remote-debugging-port=9222`.
2. Run Oracle against the running browser:
   ```bash
   pnpm run oracle -- --engine browser \
     --browser-attach-running \
     --model gpt-5.5 \
     --prompt "Give me two short markdown bullets about browser tabs"
   ```
   If the browser’s remote-debugging UI shows a different local port, rerun with `--remote-chrome <host:port>` in addition to `--browser-attach-running`.
3. Verify Oracle opens a fresh tab in the existing browser, returns the answer, and closes only that Oracle-owned tab afterward.
4. Reattach sanity check: repeat with a very short timeout if needed, then run `oracle session <id>` and confirm Oracle can reconnect to the saved tab/conversation.

## Chrome DevTools / MCP Debugging

Use this when you need to inspect the live ChatGPT composer (DOM state, markdown text, screenshots, etc.). For smaller ad‑hoc pokes, you can often rely on `pnpm tsx scripts/browser-tools.ts …` instead.

1. **Launch within tmux**

   ```bash
   tmux new -d -s oracle-browser \\
     "pnpm run oracle -- --engine browser --browser-manual-login --browser-keep-browser \\
      --model gpt-5.5 --browser-thinking-time pro --prompt 'Debug via DevTools.'"
   ```

   Keeping the run in tmux prevents your shell from blocking and ensures Chrome stays open afterward.

2. **Grab the DevTools port**
   - `tmux capture-pane -pt oracle-browser` to read the logs (`Launched Chrome … on port 56663`).
   - Verify the endpoint:
     ```bash
     curl http://127.0.0.1:<PORT>/json/version
     ```
     Note the `webSocketDebuggerUrl` for reference.

3. **Attach Chrome DevTools MCP**
   - One-off: `CHROME_DEVTOOLS_URL=http://127.0.0.1:<PORT> npx -y chrome-devtools-mcp@latest`
   - `mcporter` config snippet:
     ```json
     {
       "chrome-devtools": {
         "command": "npx",
         "args": ["-y", "chrome-devtools-mcp@latest", "--browserUrl", "http://127.0.0.1:<PORT>"]
       }
     }
     ```
   - Once the server prints `chrome-devtools-mcp exposes…`, you can list/call tools via `mcporter`.
   - Oracle’s attach-running mode no longer depends on MCP at runtime; `mcporter` remains useful here for manual inspection only.

4. **Interact & capture**
   - Use MCP tools (`click`, `evaluate_js`, `screenshot`, etc.) to debug the composer contents.
   - Record any manual actions you take (e.g., “fired evaluate_js to dump #prompt-textarea.innerText”).

5. **Cleanup**
   - `tmux kill-session -t oracle-browser`
   - `pkill -f oracle-browser-<slug>` if Chrome is still running.

> **Tip:** Running `npx chrome-devtools-mcp@latest --help` lists additional switches (custom Chrome binary, headless, viewport, etc.).

## Responses API Live Smoke Tests

These Vitest cases hit the real OpenAI API to exercise both transports:

1. Export a real key and explicitly opt in (default runs stay fast):
   ```bash
   export OPENAI_API_KEY=sk-...
   export ORACLE_LIVE_TEST=1
   pnpm vitest run tests/live/openai-live.test.ts
   ```
2. The first two tests target the standard GPT-5 (`gpt-5.1` / `gpt-5.2`) foreground
   streaming paths. The later background tests send `gpt-5.5-pro` and GPT-5.6 Sol
   with Pro mode and max reasoning effort prompts and expect the CLI to stay in
   background mode until OpenAI finishes (up to 30 minutes).
3. Watch the console for `Reconnected to OpenAI background response...` if
   you're debugging transport flakiness; the test will fail if the response
   status isn't `completed` or if the text doesn't contain the hard-coded
   smoke strings.

Skip these unless you're intentionally validating the production API; they are
fully gated behind `ORACLE_LIVE_TEST=1` to avoid accidental CI runs.

### Opt-in background browser input

Run `node --import tsx scripts/browser-no-focus-proof.mjs` after installing development dependencies. It uses a disposable, signed-out Chrome profile and synthetic text/file inputs to compare default foreground behavior with `noFocus: true`, including the final-page cleanup replacement. On macOS, Peekaboo must be installed with a working native GUI bridge: the proof focuses Finder, samples the frontmost PID throughout launch, target creation, both trusted sends, and cleanup, and asserts that the opt-in run retains it. On Linux the proof runs headless and checks trusted submissions and cleanup; it does not claim native foreground-retention evidence. No provider login is used.
