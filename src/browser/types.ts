import type { ProviderNativeCaptureSummary } from "./chatgptConversation.js";
import type CDP from "chrome-remote-interface";
import type Protocol from "devtools-protocol";
import type {
  BrowserModelSelectionEvidence,
  BrowserThinkingSelectionEvidence,
  BrowserRunWarning,
  BrowserRuntimeMetadata,
  SessionArtifact,
} from "../sessionStore.js";
import type { ThinkingTimeLevel } from "../oracle/types.js";

export type ChromeClient = Awaited<ReturnType<typeof CDP>>;
export type CookieParam = Protocol.Network.CookieParam;
export type BrowserModelStrategy = "select" | "strict" | "current" | "ignore";
export type BrowserResearchMode = "off" | "search" | "deep";
export type BrowserArchiveMode = "auto" | "always" | "never";
/** Observe adds stream progress to the standard browser answer checks. */
export type BrowserCompletionMode = "poll" | "observe";

export interface BrowserResearchPlanMetadata {
  title: string;
  steps: string[];
  /** Whether ChatGPT is still presenting the plan or has started executing it. */
  phase: "planning" | "researching";
  /** Visible plan action, for example Edit or Update. */
  actionText?: string;
  capturedAt: string;
}

export type BrowserLogger = ((message: string) => void) & {
  verbose?: boolean;
  sessionLog?: (message: string) => void;
};

export interface BrowserAttachment {
  path: string;
  displayPath: string;
  sizeBytes?: number;
  generatedBundle?: boolean;
}

export interface BrowserGeneratedImage {
  url: string;
  alt?: string;
  width?: number;
  height?: number;
  fileId?: string;
}

export interface BrowserDownloadableFile {
  url: string;
  /** Position within the assistant turn for a linkless browser download button. */
  candidateId?: string;
  downloadUrl?: string;
  sandboxUrl?: string;
  filename?: string;
  label?: string;
  mimeType?: string;
}

export interface SavedBrowserImage extends SessionArtifact {
  kind: "image";
  url: string;
  finalUrl?: string;
  alt?: string;
  width?: number;
  height?: number;
  fileId?: string;
}

export interface SavedBrowserFile extends SessionArtifact {
  kind: "file";
  url: string;
  finalUrl?: string;
  sandboxUrl?: string;
  filename?: string;
}

/** Settings shared by browser runs and the user config file. */
export interface BrowserPreferences {
  chromeProfile?: string | null;
  chromePath?: string | null;
  chromeCookiePath?: string | null;
  attachRunning?: boolean;
  url?: string;
  chatgptUrl?: string | null;
  timeoutMs?: number;
  debugPort?: number | null;
  inputTimeoutMs?: number;
  /** Time budget for each Chrome remote-debugging approval prompt. */
  approvalWaitMs?: number;
  /** Time budget for attachment upload/readiness before clicking send. */
  attachmentTimeoutMs?: number;
  /** Delay before rechecking the conversation after an assistant timeout. */
  assistantRecheckDelayMs?: number;
  /** Time budget for the delayed recheck attempt. */
  assistantRecheckTimeoutMs?: number;
  /** Wait for an existing shared Chrome to appear before launching a new one. */
  reuseChromeWaitMs?: number;
  /** Max time to wait for a shared manual-login profile lock (serializes parallel runs). */
  profileLockTimeoutMs?: number;
  /** Soft limit for concurrent ChatGPT tabs sharing one manual-login profile. */
  maxConcurrentTabs?: number;
  /** Delay before starting periodic auto-reattach attempts after a timeout. */
  autoReattachDelayMs?: number;
  /** Interval between auto-reattach attempts (0 disables). */
  autoReattachIntervalMs?: number;
  /** Time budget for each auto-reattach attempt. */
  autoReattachTimeoutMs?: number;
  cookieSync?: boolean;
  cookieSyncWaitMs?: number;
  headless?: boolean;
  keepBrowser?: boolean;
  hideWindow?: boolean;
  /** Avoid activating Chrome during ordinary runs. A recovery that relaunches Chrome can still activate it. */
  noFocus?: boolean;
  modelStrategy?: BrowserModelStrategy;
  remoteChrome?: { host: string; port: number } | null;
  manualLogin?: boolean;
  manualLoginProfileDir?: string | null;
  manualLoginCookieSync?: boolean;
  thinkingTime?: ThinkingTimeLevel;
  /** Browser-only research mode. "deep" activates ChatGPT Deep Research. */
  researchMode?: BrowserResearchMode;
  /** Archive completed ChatGPT conversations after local artifacts are saved. */
  archiveConversations?: BrowserArchiveMode;
  /** Opt in to saving the provider conversation document and per-turn digests. */
  captureProviderNative?: boolean;
  /** Browser answer wait strategy. Defaults to "poll"; "observe" is opt-in. */
  completionMode?: BrowserCompletionMode;
}

export interface BrowserAutomationConfig extends BrowserPreferences {
  browserTabRef?: string | null;
  cookieNames?: string[] | null;
  inlineCookies?: CookieParam[] | null;
  inlineCookiesSource?: string | null;
  desiredModel?: string | null;
  /** The caller omitted a model and inherited Oracle's browser default. */
  modelIsImplicitDefault?: boolean;
  debug?: boolean;
  allowCookieErrors?: boolean;
  remoteChromeBrowserWSEndpoint?: string | null;
  remoteChromeProfileRoot?: string | null;
  /** Source for a throwaway copy of a signed-in Chrome profile. */
  copyProfileSource?: string | null;
  resumeConversationUrl?: string | null;
}

export interface BrowserRunOptions {
  prompt: string;
  /** Canonical model key, separate from a provider-specific picker label. */
  model?: string;
  /** Cancel after a disconnect so the run releases its tab and profile slot. */
  signal?: AbortSignal;
  attachments?: BrowserAttachment[];
  /**
   * Optional secondary submission to try if the initial prompt is rejected by ChatGPT
   * (e.g. inline file paste exceeds composer limits). Intended for auto inline->upload fallback.
   */
  fallbackSubmission?: {
    prompt: string;
    attachments: BrowserAttachment[];
    prepare?: () => Promise<void>;
    pendingBundle?: {
      format: "text" | "zip";
      scope: "text-only" | "all";
    };
  };
  config?: BrowserAutomationConfig;
  log?: BrowserLogger;
  heartbeatIntervalMs?: number;
  verbose?: boolean;
  /** Session id used for cross-process browser slot diagnostics. */
  sessionId?: string;
  /** Browser-only image generation output path. */
  generateImagePath?: string;
  /** Optional output path for image operations. */
  outputPath?: string;
  /** Additional prompts to submit in the same browser conversation after the initial answer. */
  followUpPrompts?: string[];
  /**
   * Close a newly-created completed run tab even when the owning Chrome process
   * must remain alive. Used by long-lived shared browser services; incomplete
   * and attached-existing tabs are still preserved for recovery/user ownership.
   */
  closeOwnedTabOnComplete?: boolean;
  /** Close a cancelled run's owned target while keeping a shared browser process. */
  closeOwnedTabOnCancel?: boolean;
  /** Optional hook to persist runtime info and current model evidence as soon as Chrome is ready. */
  runtimeHintCb?: (
    hint: BrowserRuntimeMetadata,
    modelSelection?: BrowserModelSelectionEvidence,
  ) => void | Promise<void>;
}

export interface BrowserArchiveResult {
  mode: BrowserArchiveMode;
  attempted: boolean;
  archived: boolean;
  reason?: string;
  conversationUrl?: string;
  error?: string;
}

export interface BrowserRunResult extends BrowserRuntimeMetadata {
  /**
   * The no-focus setting a remote host actually ran with. Informational only: the caller records
   * it in the session, and a host never accepts it back as a client setting.
   */
  noFocus?: boolean;
  answerText: string;
  answerMarkdown: string;
  answerHtml?: string;
  artifacts?: SessionArtifact[];
  generatedImages?: BrowserGeneratedImage[];
  savedImages?: SavedBrowserImage[];
  downloadableFiles?: BrowserDownloadableFile[];
  savedFiles?: SavedBrowserFile[];
  archive?: BrowserArchiveResult;
  modelSelection?: BrowserModelSelectionEvidence;
  thinkingSelection?: BrowserThinkingSelectionEvidence;
  providerNativeCapture?: ProviderNativeCaptureSummary;
  warnings?: BrowserRunWarning[];
  tookMs: number;
  answerTokens: number;
  answerChars: number;
}

type OptionalBrowserKey =
  | "chromeProfile"
  | "chromePath"
  | "chromeCookiePath"
  | "desiredModel"
  | "modelIsImplicitDefault"
  | "remoteChrome"
  | "remoteChromeBrowserWSEndpoint"
  | "remoteChromeProfileRoot"
  | "thinkingTime"
  | "modelStrategy"
  | "copyProfileSource";

export type ResolvedBrowserConfig = Required<Omit<BrowserAutomationConfig, OptionalBrowserKey>> &
  Pick<BrowserAutomationConfig, OptionalBrowserKey>;
