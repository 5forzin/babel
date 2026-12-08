import type {
  KnowledgeSearchResult,
  LibraryItemKind,
  ModuleCapability,
  ModulePermission,
  SettingFieldDefinition
} from "@babel-harness/contracts";

export interface BabelModuleManifest {
  id: string;
  name: string;
  version: string;
  description: string;
  author?: string;
  homepage?: string;
  entry?: string;
  capabilities: ModuleCapability[];
  permissions?: ModulePermission[];
  settingsSchema?: SettingFieldDefinition[];
  /**
   * Optional declarative folder path (relative to module directory) scanned automatically
   * into a Library Pack so contributors can publish component kits with zero JavaScript.
   */
  libraryFolder?: string;
  libraryFramework?: string;
  libraryTags?: string[];
}

export interface BabelToolExecutionContext {
  workspaceDir: string;
  sessionId?: string;
  nodeId?: string;
  signal?: AbortSignal;
  getSetting: (key: string) => string | boolean | number | undefined;
}

export interface BabelToolContribution {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  mutating?: boolean;
  execute: (
    args: Record<string, unknown>,
    ctx: BabelToolExecutionContext
  ) => Promise<{ ok: boolean; output: string; data?: unknown }>;
}

export interface BabelKnowledgeSourceContribution {
  id: string;
  name: string;
  description: string;
  domain: string;
  search: (
    query: string,
    options: { limit: number; signal?: AbortSignal; getSetting: (key: string) => string | boolean | number | undefined }
  ) => Promise<KnowledgeSearchResult[]>;
}

export interface LibraryPackSeedItem {
  id: string;
  title: string;
  description: string;
  kind?: LibraryItemKind;
  language: string;
  framework: string;
  tags: string[];
  code: string;
  usageNotes?: string;
  dependencies?: string[];
  sourceRef?: string;
}

export interface BabelLibraryPackContribution {
  id: string;
  name: string;
  description: string;
  items: LibraryPackSeedItem[];
}

export interface AutomationSinkPayload {
  automationId: string;
  automationName: string;
  runId: string;
  status: "succeeded" | "failed";
  nodeId: string;
  modelId: string;
  outputText: string;
  errorText?: string | null;
  durationMs: number;
}

export interface BabelAutomationSinkContribution {
  id: string;
  name: string;
  description: string;
  deliver: (
    payload: AutomationSinkPayload,
    ctx: { getSetting: (key: string) => string | boolean | number | undefined }
  ) => Promise<{ ok: boolean; detail?: string }>;
}

export interface BabelModuleContext {
  moduleId: string;
  installPath?: string;
  getSetting: (key: string) => string | boolean | number | undefined;
  registerTool: (tool: BabelToolContribution) => void;
  registerKnowledgeSource: (source: BabelKnowledgeSourceContribution) => void;
  registerLibraryPack: (pack: BabelLibraryPackContribution) => void;
  registerAutomationSink: (sink: BabelAutomationSinkContribution) => void;
  log: (level: "info" | "warn" | "error", message: string) => void;
}

export interface BabelModule {
  manifest: BabelModuleManifest;
  activate: (ctx: BabelModuleContext) => Promise<void> | void;
  deactivate?: () => Promise<void> | void;
}

export function defineBabelModule(mod: BabelModule): BabelModule {
  return mod;
}
