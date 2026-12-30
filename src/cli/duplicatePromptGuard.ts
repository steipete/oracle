import type { SessionStore } from "../sessionStore.js";
import chalk from "chalk";

interface DuplicatePromptGuardOptions {
  prompt: string | undefined | null;
  browserFollowUps?: string[];
  force?: boolean;
  sessionStore: Pick<SessionStore, "listSessions">;
  log?: (message: string) => void;
}

function normalizeRunSignature(prompt: string, browserFollowUps?: string[]): string {
  const followUps = (browserFollowUps ?? [])
    .map((entry) => entry.trim())
    .filter(Boolean)
    .join("\n\n--- browser follow-up ---\n\n");
  return [prompt.trim(), followUps].filter(Boolean).join("\n\n--- browser follow-ups ---\n\n");
}

export async function shouldBlockDuplicatePrompt({
  prompt,
  browserFollowUps,
  force,
  sessionStore,
  log = console.error,
}: DuplicatePromptGuardOptions): Promise<boolean> {
  if (force) return false;
  const normalized = prompt?.trim();
  if (!normalized) return false;
  const signature = normalizeRunSignature(normalized, browserFollowUps);

  const duplicate = (await sessionStore.listSessions()).find(
    (entry) =>
      entry.status === "running" &&
      normalizeRunSignature(
        entry.options?.prompt?.trim?.() ?? "",
        entry.options?.browserFollowUps,
      ) === signature,
  );
  if (!duplicate) return false;

  log(
    chalk.yellow(
      `A session with the same prompt is already running (${duplicate.id}). Reattach with "oracle session ${duplicate.id}" or rerun with --force to start another run.`,
    ),
  );
  return true;
}
