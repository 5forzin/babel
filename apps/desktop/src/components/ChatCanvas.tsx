import type { CatalogModel, PermissionDecision } from "@babel-harness/contracts";
import {
  ArrowRightLeft,
  BookmarkCheck,
  Check,
  ChevronRight,
  Copy,
  GitCompare,
  Info,
  MoreHorizontal,
  Scale,
  Server,
  ShieldAlert,
  X
} from "lucide-react";
import React, { useEffect, useMemo, useRef, useState } from "react";
import { formatDuration, formatModelShortName, formatTokens, type MessageRecord, type StoredToolCall } from "../lib/api";
import { pendingPermissionsFor, type PendingPermission } from "../lib/permissions";
import { useBabelStore } from "../store/useBabelStore";
import { Composer } from "./Composer";
import { MarkdownView } from "./MarkdownView";
import { ThinkingOrbit } from "./ThinkingIndicator";

const TIME_GREETINGS = {
  lateNight: [
    "Quiet hours. What are we shipping tonight?",
    "Burning the midnight oil?",
    "Late night build — where do we start?",
    "Midnight focus. What's on your mind?",
    "Still up? Let's craft something sharp."
  ],
  morning: [
    "Good morning. What are we building today?",
    "Fresh start — what's first on the board?",
    "Morning. Ready to ship something great?",
    "New day, clean slate. Where do we begin?",
    "Coffee in hand. What are we tackling?"
  ],
  afternoon: [
    "Good afternoon. What's next on the list?",
    "Keeping the momentum — what are we building?",
    "Afternoon sprint. What can I help you ship?",
    "Deep in the flow — where should we dive in?",
    "What are we crafting this afternoon?"
  ],
  evening: [
    "Good evening. Wrapping up or starting fresh?",
    "Evening session — what are we working on?",
    "Quiet evening. What should we build next?",
    "One more push before calling it a day?",
    "How can I help this evening?"
  ],
  night: [
    "Night owl mode. What are we creating?",
    "Late session — let's make it count.",
    "Winding down or shipping one last thing?",
    "Night build. Where do we pick up?",
    "What are we building tonight?"
  ]
} as const;

function pickGreetingForNow(): string {
  const hour = new Date().getHours();
  const bucket =
    hour < 5
      ? TIME_GREETINGS.lateNight
      : hour < 12
        ? TIME_GREETINGS.morning
        : hour < 18
          ? TIME_GREETINGS.afternoon
          : hour < 22
            ? TIME_GREETINGS.evening
            : TIME_GREETINGS.night;
  return bucket[Math.floor(Math.random() * bucket.length)] ?? bucket[0];
}

const SUGGESTION_CHIPS = [
  {
    label: "Build a landing page with my Library",
    prompt: "Search my Living Library for UI components and design a minimalist landing page using them."
  },
  {
    label: "Research latest Node.js CVEs",
    prompt: "Use babel_research across my enabled cybersecurity sources to summarize recent critical Node.js CVEs."
  },
  {
    label: "Inspect workspace architecture",
    prompt: "Explore this workspace and explain how its core modules fit together concisely."
  }
];

function ThinkingRow({ thinking, durationMs, live = false }: { thinking: string; durationMs?: number; live?: boolean }) {
  const [open, setOpen] = useState(false);
  if (!thinking.trim()) return null;

  return (
    <div className="mb-3">
      <button
        type="button"
        aria-expanded={open}
        onClick={() => setOpen((v) => !v)}
        className="flex h-7 items-center gap-2 rounded-ctl px-1 text-[13px] text-ink-3 hover:text-ink-2"
      >
        {live ? (
          <ThinkingOrbit size={15} className="text-ink-2" />
        ) : (
          <ChevronRight className={`h-3.5 w-3.5 transition-transform ${open ? "rotate-90" : ""}`} />
        )}
        <span className={live ? "shimmer-text font-medium" : ""}>
          {live ? "Reasoning" : durationMs ? `Reasoned for ${formatDuration(durationMs)}` : "Reasoning"}
        </span>
      </button>
      {open && (
        <div className="mt-2 border-l border-strong/70 pl-4 text-[13px] leading-[20px] text-ink-2 whitespace-pre-wrap">
          {thinking}
        </div>
      )}
    </div>
  );
}

function ToolCallLine({ call, running }: { call: StoredToolCall; running: boolean }) {
  const failed = call.ok === false;
  const [open, setOpen] = useState(failed);

  return (
    <div className="text-[12px] leading-[20px]">
      <button
        type="button"
        disabled={!call.outputSummary}
        onClick={() => call.outputSummary && setOpen((v) => !v)}
        className="flex h-7 max-w-full items-center gap-2 rounded-ctl px-1 text-left text-ink-3 hover:text-ink-2 disabled:cursor-default"
      >
        {running ? (
          <ThinkingOrbit size={13} className="text-ink-2" />
        ) : (
          <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${failed ? "bg-danger" : "bg-success"}`} />
        )}
        <span className={`shrink-0 leading-none ${running ? "shimmer-text font-medium" : ""}`}>{call.name}</span>
        {call.inputSummary && <span className="truncate text-[11px] text-ink-3">{call.inputSummary}</span>}
        {failed && <span className="text-danger">failed</span>}
      </button>
      {open && call.outputSummary && (
        <pre className="mt-1 max-h-40 overflow-auto rounded-card border border-hairline bg-canvas p-3 text-[12px] text-ink-2 whitespace-pre-wrap">
          {call.outputSummary}
        </pre>
      )}
    </div>
  );
}

const PERMISSION_QUIET_BUTTON =
  "flex h-8 items-center rounded-ctl px-3 text-[13px] text-ink-2 transition-colors hover:bg-hover hover:text-ink-1 disabled:cursor-default disabled:opacity-50";

/** A tool call that waits for approval, with the answers the person can give. */
function PermissionCard({ request }: { request: PendingPermission }) {
  const resolvePermission = useBabelStore((s) => s.resolvePermission);
  const [sending, setSending] = useState(false);

  const answer = (decision: PermissionDecision) => {
    if (sending) return;
    setSending(true);
    void resolvePermission(request.sessionId, request.requestId, decision).finally(() => setSending(false));
  };

  return (
    <div
      role="group"
      aria-label={`Permission request for ${request.toolName || "a tool"}`}
      className="anim-msg-in rounded-card border border-hairline bg-surface-2 p-3 shadow-capsule"
    >
      <div className="flex items-center gap-2 text-[13px] leading-[18px]">
        <ShieldAlert className="h-4 w-4 shrink-0 text-warning" strokeWidth={1.6} />
        <span className="shrink-0 font-medium text-ink-1">Permission required</span>
        <span className="truncate text-[12px] text-ink-3">{request.toolName || "Unnamed tool"}</span>
      </div>

      <div className="mt-2 overflow-hidden rounded-ctl border border-hairline bg-canvas text-[12px] leading-[18px]">
        <div className="max-h-24 overflow-auto px-3 py-2 text-ink-1 whitespace-pre-wrap break-words">
          {request.inputSummary || "No preview available."}
        </div>
        {request.detail && (
          <pre className="max-h-40 overflow-auto border-t border-hairline px-3 py-2 text-ink-2 whitespace-pre-wrap break-words">
            {request.detail}
          </pre>
        )}
      </div>

      <div className="mt-3 flex flex-wrap items-center justify-end gap-2">
        <button type="button" disabled={sending} onClick={() => answer("deny")} className={PERMISSION_QUIET_BUTTON}>
          Deny
        </button>
        {request.canAlwaysAllow && (
          <button type="button" disabled={sending} onClick={() => answer("always")} className={PERMISSION_QUIET_BUTTON}>
            Always (Session)
          </button>
        )}
        <button
          type="button"
          disabled={sending}
          onClick={() => answer("allow")}
          className="flex h-8 items-center rounded-ctl bg-cta-bg px-3 text-[13px] font-medium text-cta-fg transition-colors hover:bg-cta-hover disabled:cursor-default disabled:opacity-50"
        >
          Allow
        </button>
      </div>
    </div>
  );
}

const MessageItem = React.memo(function MessageItem({
  msg,
  models,
  showMetrics,
  isLastAssistant,
  changedFilesCount,
  onOpenDiff,
  onDualReview,
  onHandoff,
  onSaveCode,
  onRememberRule
}: {
  msg: MessageRecord;
  models: CatalogModel[] | undefined;
  showMetrics: boolean;
  isLastAssistant: boolean;
  changedFilesCount: number;
  onOpenDiff: () => void;
  onDualReview: () => void;
  onHandoff: () => void;
  onSaveCode: (lang: string, code: string) => void;
  onRememberRule: (text: string) => void;
}) {
  const [copied, setCopied] = useState(false);
  const [remembered, setRemembered] = useState(false);
  const [menuOpen, setMenuOpen] = useState(false);
  const [detailsOpen, setDetailsOpen] = useState(false);
  const menuRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!menuOpen) return;
    const onDoc = (e: MouseEvent) => {
      if (menuRef.current && !menuRef.current.contains(e.target as Node)) setMenuOpen(false);
    };
    document.addEventListener("mousedown", onDoc);
    return () => document.removeEventListener("mousedown", onDoc);
  }, [menuOpen]);

  if (msg.role === "system") {
    return (
      <div className="flex items-center gap-4 py-2">
        <div className="h-px flex-1 bg-hairline" />
        <span className="text-[12px] text-ink-3">{msg.content}</span>
        <div className="h-px flex-1 bg-hairline" />
      </div>
    );
  }

  if (msg.role === "user") {
    return (
      <div className="anim-msg-in group flex flex-col items-end">
        <div className="max-w-[80%] rounded-float bg-surface-2 px-4 py-3 text-[15px] leading-[24px] text-ink-1 shadow-capsule whitespace-pre-wrap break-words">
          {msg.content}
        </div>
        <button
          type="button"
          onClick={() => {
            onRememberRule(msg.content);
            setRemembered(true);
            window.setTimeout(() => setRemembered(false), 2000);
          }}
          className="mt-1 flex h-6 items-center gap-1 rounded-ctl px-2 text-[11px] text-ink-3 opacity-0 transition-opacity hover:bg-hover hover:text-ink-1 group-hover:opacity-100"
        >
          <BookmarkCheck className="h-3 w-3" />
          <span>{remembered ? "Saved to Playbooks" : "Remember as rule"}</span>
        </button>
      </div>
    );
  }

  return (
    <div className="anim-msg-in group space-y-3">
      {msg.thinking && <ThinkingRow thinking={msg.thinking} durationMs={msg.usage?.durationMs} />}

      {msg.toolCalls.length > 0 && (
        <div className="space-y-1">
          {msg.toolCalls.map((call) => (
            <ToolCallLine key={call.callId} call={call} running={false} />
          ))}
        </div>
      )}

      <MarkdownView content={msg.content || "*No text output.*"} onSaveToLibrary={onSaveCode} />

      {isLastAssistant && changedFilesCount > 0 && (
        <div className="mt-4 flex h-12 items-center justify-between rounded-float bg-surface-2 pl-4 pr-2 shadow-capsule">
          <div className="flex items-center gap-2 text-[13px] text-ink-1">
            <GitCompare className="h-4 w-4 text-ink-2" strokeWidth={1.6} />
            <span className="tabular-nums">
              {changedFilesCount} {changedFilesCount === 1 ? "modified file" : "modified files"}
            </span>
          </div>
          <button type="button" onClick={onOpenDiff} className="flex h-8 items-center rounded-ctl px-3 text-[13px] font-medium text-ink-1 hover:bg-hover">
            Review Diff
          </button>
        </div>
      )}

      {(showMetrics || detailsOpen) && msg.usage && (
        <div className="flex flex-wrap items-center gap-3 pt-1 text-[11px] text-ink-3 tabular-nums">
          <span>{msg.modelId ? formatModelShortName(msg.modelId, models) : "Assistant"}</span>
          {msg.usage.inputTokens !== undefined && (
            <span>
              {formatTokens(msg.usage.inputTokens) || "0"} in · {formatTokens(msg.usage.outputTokens)} out
              {(msg.usage.cacheReadTokens ?? 0) > 0 && (
                <span title="Prompt tokens read from the provider's prompt cache">
                  {" · "}
                  {formatTokens(msg.usage.cacheReadTokens)} cached
                </span>
              )}
            </span>
          )}
          {msg.usage.durationMs !== undefined && msg.usage.durationMs > 0 && <span>{formatDuration(msg.usage.durationMs)}</span>}
        </div>
      )}

      <div className="flex items-center gap-1 opacity-0 transition-opacity group-hover:opacity-100 focus-within:opacity-100">
        <button
          type="button"
          onClick={() => {
            void navigator.clipboard?.writeText(msg.content);
            setCopied(true);
            window.setTimeout(() => setCopied(false), 1600);
          }}
          className="flex h-7 items-center gap-1 rounded-ctl px-2 text-[12px] text-ink-3 hover:bg-hover hover:text-ink-1"
        >
          {copied ? <Check className="h-3.5 w-3.5 text-success" /> : <Copy className="h-3.5 w-3.5" />}
          <span>{copied ? "Copied" : "Copy"}</span>
        </button>

        <div ref={menuRef} className="relative">
          <button type="button" onClick={() => setMenuOpen((v) => !v)} className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1">
            <MoreHorizontal className="h-4 w-4" />
          </button>
          {menuOpen && (
            <div className="anim-modal-in absolute left-0 top-8 z-30 w-48 rounded-card bg-surface-3 p-1 shadow-overlay">
              <button
                type="button"
                onClick={() => {
                  setDetailsOpen((v) => !v);
                  setMenuOpen(false);
                }}
                className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
              >
                <Info className="h-4 w-4 text-ink-2" />
                <span>{detailsOpen ? "Hide metrics" : "Show metrics"}</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onDualReview();
                }}
                className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
              >
                <Scale className="h-4 w-4 text-ink-2" />
                <span>Dual Review</span>
              </button>
              <button
                type="button"
                onClick={() => {
                  setMenuOpen(false);
                  onHandoff();
                }}
                className="flex h-8 w-full items-center gap-2 rounded-ctl px-2 text-[13px] text-ink-1 hover:bg-hover"
              >
                <ArrowRightLeft className="h-4 w-4 text-ink-2" />
                <span>Model Handoff</span>
              </button>
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

export function ChatCanvas() {
  const manifest = useBabelStore((s) => s.manifest);
  const activeSessionId = useBabelStore((s) => s.activeSessionId);
  const messages = useBabelStore((s) => s.messages);
  const streaming = useBabelStore((s) => s.streaming);
  const pendingPermissions = useBabelStore((s) => pendingPermissionsFor(s.permissions, s.activeSessionId));
  const showMetrics = useBabelStore((s) => s.showMetrics);
  const workspaceGit = useBabelStore((s) => s.workspaceGit);
  const errorBanner = useBabelStore((s) => s.errorBanner);
  const clearError = useBabelStore((s) => s.clearError);
  const sendPrompt = useBabelStore((s) => s.sendPrompt);
  const openDiffDrawer = useBabelStore((s) => s.openDiffDrawer);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);
  const runDualReview = useBabelStore((s) => s.runDualReview);
  const saveCodeToLibrary = useBabelStore((s) => s.saveCodeToLibrary);
  const rememberRule = useBabelStore((s) => s.rememberRule);

  const scrollRef = useRef<HTMLDivElement>(null);
  const isEmpty = messages.length === 0 && !streaming.active && pendingPermissions.length === 0;
  const changedCount = workspaceGit?.changedFiles.length ?? 0;
  const emptyHeading = useMemo(() => pickGreetingForNow(), [activeSessionId, isEmpty]);

  useEffect(() => {
    const el = scrollRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [messages.length, streaming.text.length, streaming.toolCalls.length, pendingPermissions.length]);

  const handleSaveCode = (lang: string, code: string) => {
    const firstLine = code.split("\n").find((l) => /(?:function|const|class|export)\s+([A-Za-z0-9_]+)/.test(l));
    const inferred = firstLine?.match(/(?:function|const|class)\s+([A-Za-z0-9_]+)/)?.[1] || `Saved ${lang || "code"} snippet`;
    void saveCodeToLibrary({ title: inferred, code, language: lang });
  };

  const handleRememberRule = (text: string) => {
    const clean = text.replace(/\s+/g, " ").trim();
    const title = clean.slice(0, 48) + (clean.length > 48 ? "…" : "");
    void rememberRule(title, clean, "global");
  };

  if (isEmpty) {
    return (
      <div className="flex flex-1 flex-col items-center justify-center overflow-y-auto px-8 pb-16">
        <div className="w-full max-w-[720px]">
          {errorBanner && (
            <div role="alert" className="mb-6 flex items-center justify-between rounded-card bg-surface-2 px-4 py-3 text-[13px] text-danger shadow-capsule">
              <span>{errorBanner}</span>
              <button type="button" onClick={clearError} className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          <h1 className="mb-8 text-center text-[27px] font-normal leading-[35px] tracking-[-0.02em] text-ink-1/95">
            {emptyHeading}
          </h1>

          <Composer autoFocus />

          <div className="mt-4 flex flex-wrap items-center justify-center gap-2">
            {SUGGESTION_CHIPS.map((chip) => (
              <button
                key={chip.label}
                type="button"
                onClick={() => void sendPrompt(chip.prompt)}
                className="flex h-8 items-center rounded-full border border-hairline px-3 text-[13px] text-ink-2 transition-colors hover:border-strong hover:bg-hover hover:text-ink-1"
              >
                {chip.label}
              </button>
            ))}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="relative flex min-h-0 flex-1 flex-col">
      <div ref={scrollRef} className="flex-1 overflow-y-auto px-8 pb-40 pt-6">
        <div className="mx-auto w-full max-w-[720px] space-y-8">
          {errorBanner && (
            <div role="alert" className="flex items-center justify-between rounded-card bg-surface-2 px-4 py-3 text-[13px] text-danger shadow-capsule">
              <span>{errorBanner}</span>
              <button type="button" onClick={clearError} className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-2 hover:bg-hover">
                <X className="h-4 w-4" />
              </button>
            </div>
          )}

          {messages.map((msg, idx) => (
            <MessageItem
              key={msg.id}
              msg={msg}
              models={manifest?.models}
              showMetrics={showMetrics}
              isLastAssistant={msg.role === "assistant" && idx === messages.length - 1 && !streaming.active}
              changedFilesCount={changedCount}
              onOpenDiff={() => openDiffDrawer(null)}
              onDualReview={() => void runDualReview()}
              onHandoff={() => setActiveModal("handoff")}
              onSaveCode={handleSaveCode}
              onRememberRule={handleRememberRule}
            />
          ))}

          {streaming.active && (
            <div className="anim-msg-in space-y-3" aria-live="polite">
              {!streaming.text && !streaming.thinking && (
                <div className="flex items-center gap-2 py-1 text-[13px]">
                  <ThinkingOrbit size={16} className="text-ink-2" />
                  <span className="shimmer-text font-medium">{streaming.statusDetail || "Thinking"}</span>
                </div>
              )}
              {streaming.thinking && <ThinkingRow thinking={streaming.thinking} live={!streaming.text} />}
              {streaming.toolCalls.length > 0 && (
                <div className="space-y-1">
                  {streaming.toolCalls.map((call) => (
                    <ToolCallLine key={call.callId} call={call} running={call.ok === undefined} />
                  ))}
                </div>
              )}
              {streaming.subagents.map((sa) => (
                <div key={sa.taskId} className="flex items-center gap-3 rounded-card border border-hairline bg-surface-2 px-3 py-2 text-[12px]">
                  <Server className="h-4 w-4 shrink-0 text-accent" />
                  <div className="min-w-0 flex-1">
                    <div className="font-medium text-ink-1">Remote Node: {sa.nodeName}</div>
                    <div className="truncate text-ink-3">{sa.detail}</div>
                  </div>
                  <span className={`text-[11px] font-medium ${sa.status === "error" ? "text-danger" : sa.status === "done" ? "text-success" : "text-accent"}`}>
                    {sa.status}
                  </span>
                </div>
              ))}
              {streaming.text && <MarkdownView content={streaming.text} onSaveToLibrary={handleSaveCode} />}
            </div>
          )}

          {pendingPermissions.length > 0 && (
            <div className="space-y-3" aria-live="polite">
              {pendingPermissions.map((request) => (
                <PermissionCard key={request.requestId} request={request} />
              ))}
            </div>
          )}
        </div>
      </div>

      <div className="pointer-events-none absolute inset-x-0 bottom-0 flex flex-col items-center">
        <div className="h-10 w-full bg-gradient-to-t from-surface-1 to-transparent" />
        <div className="pointer-events-auto w-full bg-surface-1 px-8 pb-5">
          <div className="mx-auto w-full max-w-[720px]">
            <Composer />
          </div>
        </div>
      </div>
    </div>
  );
}
