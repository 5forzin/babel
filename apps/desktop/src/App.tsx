import { PanelLeft } from "lucide-react";
import { useEffect } from "react";
import { AutomationsView } from "./components/AutomationsView";
import { BrowserPane } from "./components/BrowserPane";
import { ChatCanvas } from "./components/ChatCanvas";
import { CommandPalette } from "./components/CommandPalette";
import { DiffDrawer } from "./components/DiffDrawer";
import { LibraryView } from "./components/LibraryView";
import { ModulesView } from "./components/ModulesView";
import { NodesView } from "./components/NodesView";
import { ProviderOnboarding } from "./components/ProviderOnboarding";
import { ReviewDrawer } from "./components/ReviewDrawer";
import { SettingsModal } from "./components/SettingsModal";
import { Sidebar } from "./components/Sidebar";
import { TerminalPane } from "./components/TerminalPane";
import { TitleBar } from "./components/TitleBar";
import { useBabelStore } from "./store/useBabelStore";

export function App() {
  const initialized = useBabelStore((s) => s.initialized);
  const activeView = useBabelStore((s) => s.activeView);
  const sidebarOpen = useBabelStore((s) => s.sidebarOpen);
  const toastMessage = useBabelStore((s) => s.toastMessage);
  const initialize = useBabelStore((s) => s.initialize);
  const toggleSidebar = useBabelStore((s) => s.toggleSidebar);
  const createNewSession = useBabelStore((s) => s.createNewSession);
  const setActiveModal = useBabelStore((s) => s.setActiveModal);

  useEffect(() => {
    void initialize();
  }, [initialize]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "b") {
        e.preventDefault();
        toggleSidebar();
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setActiveModal("commands");
      } else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "n") {
        e.preventDefault();
        void createNewSession();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [toggleSidebar, setActiveModal, createNewSession]);

  if (!initialized) {
    return (
      <div className="flex h-screen w-screen items-center justify-center bg-canvas text-[13px] text-ink-3">
        Starting Babel...
      </div>
    );
  }

  return (
    <div
      className="shell"
      data-rail={sidebarOpen ? "open" : "closed"}
      data-platform={window.babelDesktop?.platform || "win32"}
    >
      {!sidebarOpen && (
        <button
          type="button"
          aria-label="Open sidebar"
          onClick={toggleSidebar}
          className="rail-toggle titlebar-no-drag"
        >
          <PanelLeft className="h-4 w-4" strokeWidth={1.6} />
        </button>
      )}

      <div className="rail">
        <Sidebar />
      </div>

      <TitleBar />

      <main className="workspace">
        {/* Primary column: Active View sheet + optional docked Integrated Terminal */}
        <div className="flex min-h-0 min-w-0 flex-1 flex-col gap-1.5">
          <div className="sheet flex min-h-0 flex-1 flex-col">
            {activeView === "chat" && <ChatCanvas />}
            {activeView === "library" && <LibraryView />}
            {activeView === "automations" && <AutomationsView />}
            {activeView === "nodes" && <NodesView />}
            {activeView === "modules" && <ModulesView />}
          </div>
          <TerminalPane />
        </div>

        {/* Optional right split pane: Embedded Browser, Git Diff, or Dual Review */}
        <BrowserPane />
        <DiffDrawer />
        <ReviewDrawer />
      </main>

      <SettingsModal />
      <CommandPalette />
      <ProviderOnboarding />

      {toastMessage && (
        <div className="anim-modal-in fixed bottom-5 right-5 z-[70] rounded-card bg-surface-3 px-4 py-2.5 text-[13px] font-medium text-ink-1 shadow-overlay">
          {toastMessage}
        </div>
      )}
    </div>
  );
}
