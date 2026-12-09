#!/usr/bin/env node
// Synthetic pages only: a fresh profile and blocked network never touch signed-in sessions.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import puppeteer from "puppeteer-core";
import { geminiThinkingDomProvider } from "../dist/src/browser/providers/geminiThinkingDomProvider.js";
import { runProviderSubmissionFlow } from "../dist/src/browser/providerDomFlow.js";

const chromePath = [
  process.env.CHROME_PATH,
  "/usr/bin/chromium",
  "/usr/bin/chromium-browser",
  "/usr/bin/google-chrome",
].find((p) => p && existsSync(p));
assert.ok(chromePath, "Set CHROME_PATH to an installed Chromium binary");
const root = await mkdtemp(path.join(os.tmpdir(), "oracle-gemini-thinking-proof-"));
let browser;
try {
  browser = await puppeteer.launch({
    executablePath: chromePath,
    userDataDir: root,
    headless: true,
    args: ["--no-sandbox", "--disable-dev-shm-usage", "--disable-extensions"],
  });
  const page = await browser.newPage();
  await page.setRequestInterception(true);
  page.on("request", (request) => request.abort());
  for (const [mode, title, active, success] of [
    ["extended-thinking", "Extended Thinking", "Extended Thinking", true],
    ["extended-thinking", "Complex Problem Solving", "Complex Problem Solving", true],
    ["deep-think", "Deep Thinking", "Deep Thinking", true],
    ["deep-think", "Max Parallel Reasoning", "Max Parallel Reasoning", true],
    ["extended-thinking", "Deep Think", "Deep Think", false],
    ["extended-thinking", "Extended Thinking", "Deep Think", false],
  ]) {
    await page.setContent(`<button class="toolbox-drawer-button">Tools</button>
      <button role="menuitemcheckbox" onclick="document.querySelector('#active').hidden=false">${title}</button>
      <button id="active" class="toolbox-drawer-item-deselect-button" hidden>${active}</button>
      <div contenteditable="true"></div><button class="send-button" onclick="document.body.dataset.sent='yes'">Send</button>`);
    const run = () =>
      runProviderSubmissionFlow(geminiThinkingDomProvider, {
        prompt: "Synthetic fixture prompt",
        evaluate: (expression) => page.evaluate(expression),
        delay: async () => {},
        state: { thinkingMode: mode },
      });
    if (success) await run();
    else await assert.rejects(run);
    assert.equal(await page.evaluate(() => document.body.dataset.sent === "yes"), success);
    console.log(`PASS ${mode}: ${title} / active=${active} / submitted=${success}`);
  }
} finally {
  await browser?.close();
  await rm(root, { recursive: true, force: true });
}
