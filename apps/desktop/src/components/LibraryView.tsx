import type { CloudRegistryItem, KnowledgeSearchResult } from "@babel-harness/contracts";
import { BookOpen, Cloud, CloudUpload, Download, FolderPlus, Lock, Plus, Search, Send, Shield, Sparkles, Trash2, Wrench } from "lucide-react";
import { useEffect, useState } from "react";
import { babelApi } from "../lib/api";
import { useBabelStore } from "../store/useBabelStore";
import { Switch } from "./Switch";

export function LibraryView() {
  const libraryItems = useBabelStore((s) => s.libraryItems);
  const playbooks = useBabelStore((s) => s.playbooks);
  const toolNotes = useBabelStore((s) => s.toolNotes);
  const knowledgeSources = useBabelStore((s) => s.knowledgeSources);
  const cloud = useBabelStore((s) => s.cloud);
  const refreshLibrary = useBabelStore((s) => s.refreshLibrary);
  const refreshPlaybooks = useBabelStore((s) => s.refreshPlaybooks);
  const setComposerDraft = useBabelStore((s) => s.setComposerDraft);
  const setActiveView = useBabelStore((s) => s.setActiveView);
  const openSettings = useBabelStore((s) => s.openSettings);
  const showToast = useBabelStore((s) => s.showToast);

  const [tab, setTab] = useState<"components" | "cloud" | "playbooks" | "research">("components");
  const [searchQ, setSearchQ] = useState("");
  const [selectedPack, setSelectedPack] = useState<string>("ALL");

  // Cloud Registry state
  const [cloudQ, setCloudQ] = useState("");
  const [cloudItems, setCloudItems] = useState<CloudRegistryItem[]>([]);
  const [cloudLoading, setCloudLoading] = useState(false);
  const [cloudError, setCloudError] = useState<string | null>(null);

  const loadCloudRegistry = async (q = cloudQ) => {
    setCloudLoading(true);
    setCloudError(null);
    try {
      const res = await babelApi.cloudRegistry(q);
      setCloudItems(res.items);
    } catch (err) {
      setCloudError(err instanceof Error ? err.message : String(err));
    } finally {
      setCloudLoading(false);
    }
  };

  useEffect(() => {
    if (tab === "cloud") void loadCloudRegistry(cloudQ);
  }, [tab]);

  // Add component form
  const [addingComp, setAddingComp] = useState(false);
  const [compTitle, setCompTitle] = useState("");
  const [compLang, setCompLang] = useState("tsx");
  const [compTags, setCompTags] = useState("react, tailwind");
  const [compCode, setCompCode] = useState("");

  // Import folder form
  const [importingFolder, setImportingFolder] = useState(false);
  const [folderPath, setFolderPath] = useState("");

  // Add playbook rule
  const [ruleTitle, setRuleTitle] = useState("");
  const [ruleBody, setRuleBody] = useState("");
  const [ruleScope, setRuleScope] = useState<"global" | "workspace" | "domain">("global");

  // Knowledge research
  const [researchQ, setResearchQ] = useState("");
  const [researchBusy, setResearchBusy] = useState(false);
  const [researchHits, setResearchHits] = useState<KnowledgeSearchResult[]>([]);

  const packs = Array.from(new Set(libraryItems.map((i) => i.packId)));
  const visibleItems = selectedPack === "ALL" ? libraryItems : libraryItems.filter((i) => i.packId === selectedPack);

  const handleSearch = (next: string) => {
    setSearchQ(next);
    void refreshLibrary(next);
  };

  const handleSaveComponent = async () => {
    if (!compTitle.trim() || !compCode.trim()) return;
    await babelApi.saveLibraryItem({
      title: compTitle.trim(),
      code: compCode,
      language: compLang,
      tags: compTags.split(",").map((t) => t.trim()).filter(Boolean)
    });
    await refreshLibrary(searchQ);
    setCompTitle("");
    setCompCode("");
    setAddingComp(false);
    showToast("Saved component into Living Library");
  };

  const handleImportFolder = async () => {
    let target = folderPath.trim();
    if (!target && window.babelDesktop?.pickFolder) {
      target = (await window.babelDesktop.pickFolder()) || "";
    }
    if (!target) return;
    try {
      const res = await babelApi.importLibraryFolder(target);
      await refreshLibrary(searchQ);
      setImportingFolder(false);
      setFolderPath("");
      showToast(`Imported ${res.importedCount} files into Living Library`);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    }
  };

  const handleSaveRule = async () => {
    if (!ruleTitle.trim() || !ruleBody.trim()) return;
    await babelApi.savePlaybook({ title: ruleTitle.trim(), rule: ruleBody.trim(), scope: ruleScope });
    await refreshPlaybooks();
    setRuleTitle("");
    setRuleBody("");
    showToast("Playbook rule saved");
  };

  const handleRunResearch = async () => {
    if (!researchQ.trim()) return;
    setResearchBusy(true);
    try {
      const { results } = await babelApi.research(researchQ.trim());
      setResearchHits(results);
    } catch (err) {
      showToast(err instanceof Error ? err.message : String(err));
    } finally {
      setResearchBusy(false);
    }
  };

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden">
      {/* Sub-navigation bar */}
      <div className="flex shrink-0 items-center justify-between border-b border-hairline px-6 py-3">
        <div className="flex items-center gap-1 rounded-ctl bg-surface-2 p-1">
          {[
            { id: "components", label: `Components (${libraryItems.length})`, icon: BookOpen },
            { id: "cloud", label: "Cloud Registry", icon: Cloud },
            { id: "playbooks", label: `Playbooks (${playbooks.length})`, icon: Sparkles },
            { id: "research", label: `Sources (${knowledgeSources.length})`, icon: Shield }
          ].map((t) => {
            const Icon = t.icon;
            return (
              <button
                key={t.id}
                type="button"
                onClick={() => setTab(t.id as typeof tab)}
                className={`flex h-7 items-center gap-1.5 rounded-tiny px-3 text-[12px] transition-colors ${
                  tab === t.id ? "bg-surface-3 font-medium text-ink-1 shadow-capsule" : "text-ink-3 hover:text-ink-1"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{t.label}</span>
              </button>
            );
          })}
        </div>

        {tab === "components" && (
          <div className="flex items-center gap-2">
            <button
              type="button"
              onClick={() => setImportingFolder((v) => !v)}
              className="flex h-8 items-center gap-1.5 rounded-ctl border border-hairline px-3 text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
            >
              <FolderPlus className="h-3.5 w-3.5" />
              <span>Import Folder</span>
            </button>
            <button
              type="button"
              onClick={() => setAddingComp((v) => !v)}
              className="flex h-8 items-center gap-1.5 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg"
            >
              <Plus className="h-3.5 w-3.5" />
              <span>New Component</span>
            </button>
          </div>
        )}
      </div>

      <div className="flex-1 overflow-y-auto p-6">
        {tab === "components" && (
          <div className="mx-auto max-w-5xl space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="babel-input flex h-9 min-w-[260px] flex-1 items-center gap-2 px-3">
                <Search className="h-4 w-4 text-ink-3" />
                <input
                  value={searchQ}
                  onChange={(e) => handleSearch(e.target.value)}
                  placeholder="Instant SQLite FTS5 search across components, tags, and code..."
                  className="w-full bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
                />
              </div>
              <div className="flex flex-wrap items-center gap-1">
                <button
                  type="button"
                  onClick={() => setSelectedPack("ALL")}
                  className={`h-7 rounded-ctl px-2.5 text-[12px] ${selectedPack === "ALL" ? "bg-surface-2 font-medium text-ink-1 shadow-capsule" : "text-ink-3 hover:bg-hover"}`}
                >
                  All packs
                </button>
                {packs.map((p) => (
                  <button
                    key={p}
                    type="button"
                    onClick={() => setSelectedPack(p)}
                    className={`h-7 rounded-ctl px-2.5 text-[12px] ${selectedPack === p ? "bg-surface-2 font-medium text-ink-1 shadow-capsule" : "text-ink-3 hover:bg-hover"}`}
                  >
                    {p}
                  </button>
                ))}
              </div>
            </div>

            {importingFolder && (
              <div className="flex items-center gap-2 rounded-card border border-strong bg-surface-2 p-3.5">
                <input
                  value={folderPath}
                  onChange={(e) => setFolderPath(e.target.value)}
                  placeholder="Absolute path to UI component folder or local repo..."
                  className="babel-input h-9 flex-1 px-3 text-[13px]"
                />
                <button type="button" onClick={() => void handleImportFolder()} className="h-9 rounded-ctl bg-cta-bg px-4 text-[12px] font-medium text-cta-fg">
                  Index Folder
                </button>
              </div>
            )}

            {addingComp && (
              <div className="space-y-3 rounded-card border border-strong bg-surface-2 p-4">
                <div className="grid grid-cols-3 gap-3">
                  <input value={compTitle} onChange={(e) => setCompTitle(e.target.value)} placeholder="Component title" className="babel-input h-9 px-3 text-[13px]" />
                  <input value={compLang} onChange={(e) => setCompLang(e.target.value)} placeholder="Language (tsx)" className="babel-input h-9 px-3 text-[13px]" />
                  <input value={compTags} onChange={(e) => setCompTags(e.target.value)} placeholder="Tags (comma-separated)" className="babel-input h-9 px-3 text-[13px]" />
                </div>
                <textarea
                  rows={6}
                  value={compCode}
                  onChange={(e) => setCompCode(e.target.value)}
                  placeholder="Paste reusable component or pattern code..."
                  className="babel-input w-full p-3 text-[13px]"
                />
                <div className="flex justify-end gap-2">
                  <button type="button" onClick={() => setAddingComp(false)} className="h-8 rounded-ctl px-3 text-[12px] text-ink-2 hover:bg-hover">
                    Cancel
                  </button>
                  <button type="button" onClick={() => void handleSaveComponent()} className="h-8 rounded-ctl bg-cta-bg px-3 text-[12px] font-medium text-cta-fg">
                    Save to Library
                  </button>
                </div>
              </div>
            )}

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {visibleItems.map((item) => (
                <div key={item.id} className="flex flex-col justify-between rounded-card border border-hairline bg-surface-2/60 p-4">
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div>
                        <h3 className="text-[14px] font-medium text-ink-1">{item.title}</h3>
                        <p className="mt-1 text-[12px] text-ink-3">{item.description || item.packId}</p>
                      </div>
                      <Switch
                        checked={item.enabled}
                        onChange={async (next) => {
                          await babelApi.updateLibraryItem(item.id, { enabled: next });
                          await refreshLibrary(searchQ);
                        }}
                        ariaLabel={`Enable ${item.title}`}
                      />
                    </div>
                    <div className="mt-2.5 flex flex-wrap gap-1">
                      {item.tags.slice(0, 6).map((tag) => (
                        <span key={tag} className="rounded-tiny bg-surface-3 px-1.5 py-0.5 text-[11px] text-ink-3">
                          {tag}
                        </span>
                      ))}
                    </div>
                    <pre className="mt-3 max-h-36 overflow-hidden rounded-ctl border border-hairline bg-canvas p-3 text-[12px] leading-[18px] text-ink-2">
                      {item.code.slice(0, 380)}
                    </pre>
                  </div>
                  <div className="mt-3 flex items-center justify-between pt-2 border-t border-hairline">
                    <div className="flex items-center gap-1">
                      <button
                        type="button"
                        onClick={() => {
                          setComposerDraft(`Use my library component "${item.title}" (id: ${item.id}) to build: `);
                          setActiveView("chat");
                        }}
                        className="flex h-7 items-center gap-1.5 rounded-ctl px-2 text-[12px] font-medium text-ink-1 hover:bg-hover"
                      >
                        <Send className="h-3.5 w-3.5" />
                        <span>Use in Chat</span>
                      </button>
                      {cloud?.signedIn && (
                        <button
                          type="button"
                          title="Publish to Babel Cloud Registry"
                          onClick={async () => {
                            try {
                              await babelApi.cloudPublish(item.id, "free");
                              showToast(`Published "${item.title}" to Babel Cloud`);
                            } catch (err) {
                              showToast(err instanceof Error ? err.message : String(err));
                            }
                          }}
                          className="flex h-7 items-center gap-1 rounded-ctl px-2 text-[12px] text-ink-2 hover:bg-hover hover:text-ink-1"
                        >
                          <CloudUpload className="h-3.5 w-3.5" />
                          <span>Publish</span>
                        </button>
                      )}
                    </div>
                    <button
                      type="button"
                      onClick={async () => {
                        await babelApi.deleteLibraryItem(item.id);
                        await refreshLibrary(searchQ);
                      }}
                      className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:bg-hover hover:text-danger"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {tab === "cloud" && (
          <div className="mx-auto max-w-5xl space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <form
                onSubmit={(e) => {
                  e.preventDefault();
                  void loadCloudRegistry(cloudQ);
                }}
                className="babel-input flex h-9 min-w-[260px] flex-1 items-center gap-2 px-3"
              >
                <Search className="h-4 w-4 text-ink-3" />
                <input
                  value={cloudQ}
                  onChange={(e) => setCloudQ(e.target.value)}
                  placeholder="Search Babel Cloud curated component packs..."
                  className="w-full bg-transparent text-[13px] text-ink-1 placeholder:text-ink-3 focus:outline-none"
                />
              </form>
              <button
                type="button"
                onClick={() => openSettings("account")}
                className="flex h-9 items-center gap-1.5 rounded-ctl border border-hairline px-3 text-[12px] text-ink-1 hover:bg-hover"
              >
                <Cloud className="h-3.5 w-3.5" />
                <span>{cloud?.signedIn ? `Plan: ${cloud.account?.plan.toUpperCase()}` : "Sign in / Upgrade"}</span>
              </button>
            </div>

            {cloudError && (
              <div className="rounded-card border border-hairline bg-surface-2/60 p-4 text-[13px] text-danger">
                Could not reach Babel Cloud ({cloud?.hubUrl}): {cloudError}
              </div>
            )}

            {cloudLoading ? (
              <div className="py-10 text-center text-[13px] text-ink-3">Loading Babel Cloud Registry...</div>
            ) : (
              <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                {cloudItems.map((item) => (
                  <div key={item.id} className="flex flex-col justify-between rounded-card border border-hairline bg-surface-2/60 p-4">
                    <div>
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <h3 className="text-[14px] font-medium text-ink-1">{item.title}</h3>
                          <p className="mt-1 text-[12px] text-ink-3">{item.description}</p>
                        </div>
                        <span className="rounded-full border border-hairline bg-surface-3 px-2 py-0.5 text-[10px] font-semibold uppercase text-ink-2">
                          {item.requiredPlan}
                        </span>
                      </div>
                      {item.previewHtml && (
                        <iframe
                          title={item.title}
                          sandbox="allow-scripts"
                          srcDoc={item.previewHtml}
                          className="mt-3 h-36 w-full rounded-ctl border border-hairline bg-canvas"
                        />
                      )}
                      <div className="mt-2.5 flex flex-wrap gap-1">
                        {item.tags.slice(0, 6).map((tag) => (
                          <span key={tag} className="rounded-tiny bg-surface-3 px-1.5 py-0.5 text-[11px] text-ink-3">
                            {tag}
                          </span>
                        ))}
                      </div>
                    </div>
                    <div className="mt-3 flex items-center justify-between border-t border-hairline pt-2.5">
                      <span className="text-[11px] text-ink-3">
                        by {item.authorName} · {item.downloads} installs
                      </span>
                      {item.locked ? (
                        <button
                          type="button"
                          onClick={() => openSettings("account")}
                          className="flex h-7 items-center gap-1.5 rounded-ctl border border-strong px-2.5 text-[12px] font-medium text-ink-1 hover:bg-hover"
                        >
                          <Lock className="h-3 w-3" />
                          <span>Unlock with {item.requiredPlan.toUpperCase()}</span>
                        </button>
                      ) : (
                        <button
                          type="button"
                          onClick={async () => {
                            try {
                              await babelApi.cloudInstall(item.id);
                              await refreshLibrary();
                              showToast(`Installed "${item.title}" into your Living Library`);
                            } catch (err) {
                              showToast(err instanceof Error ? err.message : String(err));
                            }
                          }}
                          className="flex h-7 items-center gap-1.5 rounded-ctl bg-cta-bg px-2.5 text-[12px] font-medium text-cta-fg"
                        >
                          <Download className="h-3.5 w-3.5" />
                          <span>Install to Library</span>
                        </button>
                      )}
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        )}

        {tab === "playbooks" && (
          <div className="mx-auto max-w-4xl space-y-6">
            <div className="rounded-card border border-hairline bg-surface-2/60 p-4 space-y-3">
              <div className="text-[13px] font-medium text-ink-1">Add Learned Rule (Zero SKILL.md boilerplate)</div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                <input value={ruleTitle} onChange={(e) => setRuleTitle(e.target.value)} placeholder="Short title (e.g. Prefer Tailwind v4)" className="babel-input h-9 px-3 text-[13px] sm:col-span-2" />
                <select value={ruleScope} onChange={(e) => setRuleScope(e.target.value as typeof ruleScope)} className="babel-input h-9 px-2.5 text-[13px]">
                  <option value="global" className="bg-surface-3">Global</option>
                  <option value="workspace" className="bg-surface-3">Current Workspace</option>
                  <option value="domain" className="bg-surface-3">Domain</option>
                </select>
              </div>
              <textarea value={ruleBody} onChange={(e) => setRuleBody(e.target.value)} rows={2} placeholder="Instruction injected automatically when active..." className="babel-input w-full p-3 text-[13px]" />
              <div className="flex justify-end">
                <button type="button" onClick={() => void handleSaveRule()} className="h-8 rounded-ctl bg-cta-bg px-3.5 text-[12px] font-medium text-cta-fg">
                  Save Rule
                </button>
              </div>
            </div>

            <div className="space-y-2">
              <h3 className="text-[13px] font-medium text-ink-2">Active Playbook Rules</h3>
              {playbooks.length === 0 ? (
                <div className="rounded-card border border-hairline bg-surface-2/40 p-5 text-[13px] text-ink-3">
                  No rules yet. Click "Remember as rule" on any chat correction or add one above.
                </div>
              ) : (
                playbooks.map((pb) => (
                  <div key={pb.id} className="flex items-start justify-between gap-4 rounded-card border border-hairline bg-surface-2/60 p-3.5">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-ink-1">{pb.title}</span>
                        <span className="rounded bg-surface-3 px-1.5 py-0.5 text-[10px] text-ink-3">{pb.scope}</span>
                      </div>
                      <p className="mt-1 text-[13px] text-ink-2">{pb.rule}</p>
                    </div>
                    <div className="flex items-center gap-2">
                      <Switch
                        checked={pb.enabled}
                        onChange={async (next) => {
                          await babelApi.updatePlaybook(pb.id, { enabled: next });
                          await refreshPlaybooks();
                        }}
                        ariaLabel={`Toggle rule ${pb.title}`}
                      />
                      <button
                        type="button"
                        onClick={async () => {
                          await babelApi.deletePlaybook(pb.id);
                          await refreshPlaybooks();
                        }}
                        className="flex h-7 w-7 items-center justify-center rounded-ctl text-ink-3 hover:text-danger"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))
              )}
            </div>

            <div className="space-y-2">
              <div className="flex items-center gap-2 text-[13px] font-medium text-ink-2">
                <Wrench className="h-4 w-4" />
                <span>Automatic Tool Learning Notes ({toolNotes.length})</span>
              </div>
              {toolNotes.length === 0 ? (
                <div className="rounded-card border border-hairline bg-surface-2/40 p-4 text-[12px] text-ink-3">
                  As Babel executes your module tools successfully, verified call patterns appear here automatically.
                </div>
              ) : (
                toolNotes.map((tn) => (
                  <div key={tn.id} className="flex items-center justify-between rounded-card border border-hairline bg-surface-2/60 px-3.5 py-2.5 text-[12px]">
                    <div className="min-w-0">
                      <span className="font-medium text-ink-1">{tn.toolName}</span>
                      <span className="mx-2 text-ink-3">·</span>
                      <span className="text-ink-2">{tn.exampleInput || tn.note}</span>
                    </div>
                    <span className="shrink-0 text-[11px] text-ink-3 tabular-nums">{tn.successCount}× verified</span>
                  </div>
                ))
              )}
            </div>
          </div>
        )}

        {tab === "research" && (
          <div className="mx-auto max-w-4xl space-y-5">
            <div className="flex flex-wrap gap-1.5">
              {knowledgeSources.map((s) => (
                <span key={s.id} className="rounded-full border border-hairline bg-surface-2 px-2.5 py-1 text-[11px] text-ink-2">
                  {s.name} ({s.domain})
                </span>
              ))}
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                void handleRunResearch();
              }}
              className="flex items-center gap-2"
            >
              <input
                value={researchQ}
                onChange={(e) => setResearchQ(e.target.value)}
                placeholder="Query across NVD CVE, GitHub Advisories, CISA KEV, configured forums, local docs & RSS..."
                className="babel-input h-10 flex-1 px-3.5 text-[13px]"
              />
              <button
                type="submit"
                disabled={researchBusy}
                className="h-10 rounded-ctl bg-cta-bg px-4 text-[13px] font-medium text-cta-fg disabled:opacity-40"
              >
                {researchBusy ? "Searching..." : "Search Sources"}
              </button>
            </form>

            <div className="space-y-3">
              {researchHits.map((hit, idx) => (
                <div key={`${hit.sourceId}-${idx}`} className="rounded-card border border-hairline bg-surface-2/60 p-4">
                  <div className="flex items-center justify-between gap-2">
                    <span className="text-[13px] font-medium text-ink-1">{hit.title}</span>
                    <span className="rounded bg-surface-3 px-2 py-0.5 text-[11px] text-ink-3">{hit.sourceName}</span>
                  </div>
                  <p className="mt-1.5 text-[13px] text-ink-2">{hit.snippet}</p>
                  {hit.url && (
                    <a href={hit.url} target="_blank" rel="noopener noreferrer" className="mt-2 inline-block text-[12px] text-accent hover:underline">
                      {hit.url}
                    </a>
                  )}
                </div>
              ))}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
