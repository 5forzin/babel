import { Scale, X } from "lucide-react";
import { formatModelShortName } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";
import { MarkdownView } from "./MarkdownView";
import { RightSidebarBackButton } from "./RightSidebar";

export function ReviewDrawer({ embedded = false, onBackToMenu }: { embedded?: boolean; onBackToMenu?: () => void } = {}) {
  const reviewDrawerOpen = useBabelStore((s) => s.reviewDrawerOpen);
  const closeRightSidebar = useBabelStore((s) => s.closeRightSidebar);
  const manifest = useBabelStore((s) => s.manifest);
  const dualReview = useBabelStore((s) => s.dualReview);
  const setReviewerModelId = useBabelStore((s) => s.setReviewerModelId);
  const runDualReview = useBabelStore((s) => s.runDualReview);

  if (!embedded && !reviewDrawerOpen) return null;

  return (
    <aside className={`sheet flex shrink-0 flex-col ${embedded ? "h-full w-full" : "anim-drawer-in w-[clamp(360px,42%,640px)]"}`}>
      <div className="flex h-10 shrink-0 items-center justify-between border-b border-hairline p-1 pl-2">
        <div className="flex items-center gap-1.5">
          {onBackToMenu && <RightSidebarBackButton onClick={onBackToMenu} />}
          <Scale className="h-4 w-4 text-ink-2" />
          <h2 className="text-[13px] font-medium text-ink-1">Dual Review</h2>
        </div>
        <button type="button" onClick={closeRightSidebar} className="flex h-8 w-8 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-ink-1">
          <X className="h-4 w-4" />
        </button>
      </div>

      <div className="shrink-0 space-y-3 border-b border-hairline p-4">
        <p className="text-[13px] text-ink-2">Audit your current diff or last response with an independent second model.</p>
        <div className="flex items-center gap-2">
          <select
            value={dualReview.reviewerModelId}
            onChange={(e) => setReviewerModelId(e.target.value)}
            className="babel-input h-8 flex-1 rounded-ctl px-2.5 text-[13px]"
          >
            {(manifest?.models ?? []).map((m) => (
              <option key={m.id} value={m.id} className="bg-surface-3 text-ink-1">
                {formatModelShortName(m.id, manifest?.models)}
              </option>
            ))}
          </select>
          <button
            type="button"
            disabled={dualReview.active}
            onClick={() => void runDualReview()}
            className="flex h-8 shrink-0 items-center rounded-ctl bg-cta-bg px-3 text-[13px] font-medium text-cta-fg disabled:opacity-40"
          >
            {dualReview.active ? "Reviewing..." : "Run"}
          </button>
        </div>
      </div>

      <div className="flex-1 overflow-y-auto p-4">
        {dualReview.error && <div className="text-[13px] text-danger">{dualReview.error}</div>}
        {dualReview.text && <MarkdownView content={dualReview.text} />}
      </div>
    </aside>
  );
}
