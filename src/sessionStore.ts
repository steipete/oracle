import * as sessions from "./sessionManager.js";

export const sessionStore = {
  ensureStorage: sessions.ensureSessionStorage,
  createSession: sessions.initializeSession,
  readSession: sessions.readSessionMetadata,
  updateSession: sessions.updateSessionMetadata,
  createLogWriter: sessions.createSessionLogWriter,
  updateModelRun: sessions.updateModelRunMetadata,
  readLog: sessions.readSessionLog,
  readModelLog: sessions.readModelLog,
  readRequest: sessions.readSessionRequest,
  listSessions: sessions.listSessionsMetadata,
  filterSessions: sessions.filterSessionsByRange,
  deleteOlderThan: sessions.deleteSessionsOlderThan,
  getPaths: sessions.getSessionPaths,
  sessionsDir: sessions.getSessionsDir,
};

export type SessionStore = typeof sessionStore;
export { wait } from "./sessionManager.js";
export type {
  SessionMetadata,
  SessionMode,
  BrowserSessionConfig,
  BrowserRuntimeMetadata,
  BrowserRecoveryTarget,
  SessionArtifact,
  BrowserHarvestState,
  BrowserHarvestMetadata,
  BrowserModelSelectionEvidence,
  BrowserModelSelectionEvidenceStatus,
  BrowserThinkingSelectionEvidence,
  BrowserThinkingSelectionStatus,
  BrowserRunWarning,
  SessionTransportMetadata,
  SessionUserErrorMetadata,
  SessionStatus,
  SessionModelRun,
} from "./sessionManager.js";
export type { BrowserResearchPlanMetadata } from "./browser/types.js";

export async function pruneOldSessions(
  hours?: number,
  log?: (message: string) => void,
): Promise<void> {
  if (typeof hours !== "number" || Number.isNaN(hours) || hours <= 0) {
    return;
  }
  const result = await sessionStore.deleteOlderThan({ hours });
  if (result.deleted > 0) {
    log?.(`Pruned ${result.deleted} stored sessions older than ${hours}h.`);
  }
}
