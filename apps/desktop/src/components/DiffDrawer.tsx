import { ChevronDown, ChevronRight, RefreshCw, Scale, X } from "lucide-react";
import { useMemo, useState } from "react";
import { parseUnifiedDiffLines } from "../lib/markdown";
import { useBabelStore } from "../store/useBabelStore";
import { RightSidebarBackButton } from "./RightSidebar";

export function DiffDrawer({ embedded = false, onBackToMenu }: { embedded?: boolean; onBackToMenu?: () => void } = {}) {
  const diffDrawerOpen = useBabelStore((s) => s.diffDrawerOpen);
  const closeRightSidebar = useBabelStore((s) => s.closeRightSidebar);
  const workspaceGit = useBabelStore((s) => s.workspaceGit);
  const workspaceDiff = useBabelStore((s) => s.workspaceDiff);
  const diffError = useBabelStore((s) => s.diffError);
  const selectedDiffFile = useBabelStore((s) => s.selectedDiffFile);
  const refreshDiff = useBabelStore((s) => s.refreshDiff);
  const refreshWorkspace = useBabelStore((s) => s.refreshWorkspace);
  const runDualReview = useBabelStore((s) => s.runDualReview);

  const [filesOpen, setFilesOpen] = useState(true);
  const diffLines = useMemo(() => parseUnifiedDiffLines(workspaceDiff), [workspaceDiff]);

  if (!embedded && !diffDrawerOpen) return null;
  const files = workspaceGit?.changedFiles ?? [];

  return (
    <aside className={`sheet flex shrink-0 flex-col ${embedded ? "h-full w-full" : "anim-drawer-in w-[clamp(360px,42%,640px)]"}`}>
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-hairline p-1 pl-2">
        <div className="flex items-center gap-1.5">
          {onBackToMenu && <RightSidebarBackButton onClick={onBackToMenu} />}
          <h2 className="text-[13px] font-medium text-ink-1">Git Diff</h2>
          <span className="text-[11px] text-ink-3 tabular-nums">{files.length}</span>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            onClick={() => {
              void refreshWorkspace();
              void refreshDiff(selectedDiffFile);
            }}
            className="flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1"
          >
            <RefreshCw className="h-4 w-4" />
          </button>
          <button type="button" onClick={closeRightSidebar} className="flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1">
            <X className="h-4 w-4" />
          </button>
        </div>
      </div>

      {files.length > 0 && (
        <div className="shrink-0 border-b border-hairline px-3 py-2">
          <button type="button" onClick={() => setFilesOpen((v) => !v)} className="flex h-7 items-center gap-2 text-[12px] text-ink-3 hover:text-ink-1">
            {filesOpen ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
            <span>Changed files</span>
          </button>
          {filesOpen && (
            <div className="mt-1 max-h-44 space-y-1 overflow-y-auto">
              <button
                type="button"
                onClick={() => void refreshDiff(null)}
                className={`flex h-7 w-full items-center justify-between rounded-ctl px-2.5 text-[12px] ${
                  selectedDiffFile === null ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover"
                }`}
              >
                <span>All files</span>
                <span>{files.length}</span>
              </button>
              {files.map((f) => (
                <button
                  key={f.path}
                  type="button"
                  onClick={() => void refreshDiff(f.path)}
                  className={`flex h-7 w-full items-center justify-between gap-2 rounded-ctl px-2.5 text-[12px] ${
                    selectedDiffFile === f.path ? "bg-surface-2 text-ink-1 shadow-capsule" : "text-ink-2 hover:bg-hover"
                  }`}
                >
                  <span className="truncate">{f.path}</span>
                  <span className="shrink-0 tabular-nums">
                    <span className="text-success">+{f.additions}</span> <span className="text-danger">-{f.deletions}</span>
                  </span>
                </button>
              ))}
            </div>
          )}
        </div>
      )}

      <div className="flex-1 overflow-auto bg-canvas">
        {diffError ? (
          <div className="p-4 text-[13px] text-danger">{diffError}</div>
        ) : diffLines.length > 0 ? (
          <pre className="p-4 text-[12px] leading-[20px] tabular-nums">
            {diffLines.slice(0, 1500).map((line, i) => {
              const cls =
                line.kind === "add"
                  ? "diff-add"
                  : line.kind === "del"
                    ? "diff-del"
                    : line.kind === "hunk"
                      ? "text-accent"
                      : line.kind === "header"
                        ? "text-ink-1"
                        : "text-ink-2";
              return (
                <div key={i} className={`-mx-4 px-4 ${cls}`}>
                  {line.text || " "}
                </div>
              );
            })}
          </pre>
        ) : (
          <div className="p-6 text-[13px] text-ink-3">No uncommitted diff lines to show.</div>
        )}
      </div>

      <div className="flex h-10 shrink-0 items-center justify-between border-t border-hairline p-1">
        <button type="button" onClick={() => void runDualReview()} className="flex h-8 items-center gap-2 rounded-ctl px-3 text-[13px] text-ink-2 hover:bg-hover hover:text-ink-1">
          <Scale className="h-4 w-4" />
          <span>Dual Review</span>
        </button>
        <button type="button" onClick={closeRightSidebar} className="flex h-8 items-center rounded-ctl bg-cta-bg px-3 text-[13px] font-medium text-cta-fg">
          Done
        </button>
      </div>
    </aside>
  );
}
