import fs from "node:fs";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  ModuleCapabilitySchema,
  ModulePermissionSchema,
  SettingFieldSchema,
  type ModuleSummary
} from "@babel-harness/contracts";
import { z } from "zod";
import type {
  BabelAutomationSinkContribution,
  BabelKnowledgeSourceContribution,
  BabelLibraryPackContribution,
  BabelModule,
  BabelModuleContext,
  BabelModuleManifest,
  BabelToolContribution,
  LibraryPackSeedItem
} from "./types.js";

export const BabelModuleManifestSchema = z.object({
  id: z.string().min(2).max(128).regex(/^[a-z0-9._-]+$/i),
  name: z.string().min(1).max(160),
  version: z.string().min(1).max(64),
  description: z.string().max(2000).default(""),
  author: z.string().max(160).optional(),
  homepage: z.string().max(512).optional(),
  entry: z.string().max(256).optional(),
  capabilities: z.array(ModuleCapabilitySchema).min(1),
  permissions: z.array(ModulePermissionSchema).optional(),
  settingsSchema: z.array(SettingFieldSchema).optional(),
  libraryFolder: z.string().max(256).optional(),
  libraryFramework: z.string().max(64).optional(),
  libraryTags: z.array(z.string().min(1).max(64)).optional()
});

export interface ModuleStateStore {
  isEnabled: (moduleId: string, defaultEnabled: boolean) => boolean;
  getSettings: (moduleId: string) => Record<string, string | boolean | number>;
}

interface LoadedModuleRecord {
  manifest: BabelModuleManifest;
  source: "builtin" | "user" | "workspace";
  installPath?: string;
  moduleRef?: BabelModule;
  enabled: boolean;
  error: string | null;
  tools: BabelToolContribution[];
  knowledgeSources: BabelKnowledgeSourceContribution[];
  libraryPacks: BabelLibraryPackContribution[];
  automationSinks: BabelAutomationSinkContribution[];
}

const CODE_EXTENSIONS = new Set([".tsx", ".ts", ".jsx", ".js", ".css", ".html", ".vue", ".svelte", ".py", ".sh", ".md"]);

function scanDeclarativeLibraryFolder(
  manifest: BabelModuleManifest,
  moduleDir: string
): LibraryPackSeedItem[] {
  if (!manifest.libraryFolder) return [];
  const root = path.resolve(moduleDir, manifest.libraryFolder);
  if (!root.startsWith(path.resolve(moduleDir)) || !fs.existsSync(root)) {
    return [];
  }

  const items: LibraryPackSeedItem[] = [];
  const walk = (dir: string, depth: number) => {
    if (depth > 4 || items.length >= 120) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name.startsWith(".") || entry.name === "node_modules") continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, depth + 1);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!CODE_EXTENSIONS.has(ext)) continue;
        const stat = fs.statSync(fullPath);
        if (stat.size === 0 || stat.size > 120_000) continue;
        const code = fs.readFileSync(fullPath, "utf8");
        const rel = path.relative(root, fullPath).replace(/\\/g, "/");
        const baseName = path.basename(entry.name, ext);
        items.push({
          id: `${manifest.id}:${rel}`,
          title: baseName.replace(/[-_]+/g, " "),
          description: `Component from ${manifest.name} (${rel})`,
          kind: ext === ".md" ? "reference" : "component",
          language: ext.slice(1) || "txt",
          framework: manifest.libraryFramework || "react",
          tags: Array.from(
            new Set([
              ...(manifest.libraryTags ?? []),
              ext.slice(1),
              ...rel.split("/").slice(0, -1)
            ].filter(Boolean))
          ),
          code,
          sourceRef: rel
        });
      }
    }
  };
  walk(root, 0);
  return items;
}

export class BabelModuleHost {
  private readonly records = new Map<string, LoadedModuleRecord>();
  private readonly stateStore: ModuleStateStore;
  private readonly logger: (level: "info" | "warn" | "error", moduleId: string, msg: string) => void;

  constructor(options?: {
    stateStore?: ModuleStateStore;
    logger?: (level: "info" | "warn" | "error", moduleId: string, msg: string) => void;
  }) {
    this.stateStore = options?.stateStore ?? {
      isEnabled: (_id, def) => def,
      getSettings: () => ({})
    };
    this.logger = options?.logger ?? (() => {});
  }

  async registerBuiltin(mod: BabelModule, defaultEnabled = true): Promise<void> {
    const manifest = BabelModuleManifestSchema.parse(mod.manifest);
    const enabled = this.stateStore.isEnabled(manifest.id, defaultEnabled);
    const record: LoadedModuleRecord = {
      manifest,
      source: "builtin",
      moduleRef: mod,
      enabled,
      error: null,
      tools: [],
      knowledgeSources: [],
      libraryPacks: [],
      automationSinks: []
    };
    this.records.set(manifest.id, record);
    if (enabled) {
      await this.activateRecord(record);
    }
  }

  async discoverFromDirectory(
    modulesRootDir: string,
    source: "user" | "workspace"
  ): Promise<string[]> {
    const discoveredIds: string[] = [];
    if (!modulesRootDir || !fs.existsSync(modulesRootDir)) return discoveredIds;

    const entries = fs.readdirSync(modulesRootDir, { withFileTypes: true });
    for (const entry of entries) {
      if (!entry.isDirectory()) continue;
      const modDir = path.join(modulesRootDir, entry.name);
      const manifestFile = path.join(modDir, "babel.module.json");
      if (!fs.existsSync(manifestFile)) continue;

      try {
        const raw = JSON.parse(fs.readFileSync(manifestFile, "utf8")) as unknown;
        const manifest = BabelModuleManifestSchema.parse(raw);
        const enabled = this.stateStore.isEnabled(manifest.id, true);
        let modRef: BabelModule | undefined;

        if (manifest.entry) {
          const entryPath = path.resolve(modDir, manifest.entry);
          if (!entryPath.startsWith(path.resolve(modDir))) {
            throw new Error(`Module entry "${manifest.entry}" escapes module directory.`);
          }
          const imported = (await import(pathToFileURL(entryPath).href)) as {
            default?: BabelModule;
            module?: BabelModule;
          };
          modRef = imported.default ?? imported.module;
        } else if (manifest.libraryFolder) {
          const items = scanDeclarativeLibraryFolder(manifest, modDir);
          modRef = {
            manifest,
            activate(ctx) {
              ctx.registerLibraryPack({
                id: manifest.id,
                name: manifest.name,
                description: manifest.description,
                items
              });
            }
          };
        }

        const record: LoadedModuleRecord = {
          manifest,
          source,
          installPath: modDir,
          moduleRef: modRef,
          enabled,
          error: null,
          tools: [],
          knowledgeSources: [],
          libraryPacks: [],
          automationSinks: []
        };
        this.records.set(manifest.id, record);
        discoveredIds.push(manifest.id);

        if (enabled && modRef) {
          await this.activateRecord(record);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        const fallbackId = `${source}.${entry.name}`;
        this.records.set(fallbackId, {
          manifest: {
            id: fallbackId,
            name: entry.name,
            version: "0.0.0",
            description: "Failed to load module manifest",
            capabilities: ["tool"]
          },
          source,
          installPath: modDir,
          enabled: false,
          error: message,
          tools: [],
          knowledgeSources: [],
          libraryPacks: [],
          automationSinks: []
        });
      }
    }

    return discoveredIds;
  }

  private createContext(record: LoadedModuleRecord): BabelModuleContext {
    const getSetting = (key: string) => {
      const saved = this.stateStore.getSettings(record.manifest.id);
      if (saved[key] !== undefined) return saved[key];
      const field = record.manifest.settingsSchema?.find((s) => s.key === key);
      return field?.defaultValue;
    };

    return {
      moduleId: record.manifest.id,
      installPath: record.installPath,
      getSetting,
      registerTool: (tool) => {
        record.tools.push(tool);
      },
      registerKnowledgeSource: (source) => {
        record.knowledgeSources.push(source);
      },
      registerLibraryPack: (pack) => {
        record.libraryPacks.push(pack);
      },
      registerAutomationSink: (sink) => {
        record.automationSinks.push(sink);
      },
      log: (level, message) => {
        this.logger(level, record.manifest.id, message);
      }
    };
  }

  private async activateRecord(record: LoadedModuleRecord): Promise<void> {
    if (!record.moduleRef) return;
    record.tools = [];
    record.knowledgeSources = [];
    record.libraryPacks = [];
    record.automationSinks = [];
    record.error = null;

    try {
      const ctx = this.createContext(record);
      await record.moduleRef.activate(ctx);
    } catch (err) {
      record.error = err instanceof Error ? err.message : String(err);
    }
  }

  async setEnabled(moduleId: string, enabled: boolean): Promise<ModuleSummary | null> {
    const record = this.records.get(moduleId);
    if (!record) return null;

    if (record.enabled === enabled) {
      return this.toSummary(record);
    }

    record.enabled = enabled;
    if (enabled) {
      await this.activateRecord(record);
    } else {
      try {
        await record.moduleRef?.deactivate?.();
      } catch {
        // ignore deactivate cleanup error
      }
      record.tools = [];
      record.knowledgeSources = [];
      record.libraryPacks = [];
      record.automationSinks = [];
    }
    return this.toSummary(record);
  }

  getSettingGetter(moduleId: string): (key: string) => string | boolean | number | undefined {
    const record = this.records.get(moduleId);
    return (key: string) => {
      const saved = this.stateStore.getSettings(moduleId);
      if (saved[key] !== undefined) return saved[key];
      return record?.manifest.settingsSchema?.find((f) => f.key === key)?.defaultValue;
    };
  }

  getTools(): Array<BabelToolContribution & { moduleId: string }> {
    const out: Array<BabelToolContribution & { moduleId: string }> = [];
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue;
      for (const tool of rec.tools) {
        out.push({ ...tool, moduleId: rec.manifest.id });
      }
    }
    return out;
  }

  getKnowledgeSources(): Array<BabelKnowledgeSourceContribution & { moduleId: string }> {
    const out: Array<BabelKnowledgeSourceContribution & { moduleId: string }> = [];
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue;
      for (const src of rec.knowledgeSources) {
        out.push({ ...src, moduleId: rec.manifest.id });
      }
    }
    return out;
  }

  getLibraryPacks(): Array<BabelLibraryPackContribution & { moduleId: string }> {
    const out: Array<BabelLibraryPackContribution & { moduleId: string }> = [];
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue;
      for (const pack of rec.libraryPacks) {
        out.push({ ...pack, moduleId: rec.manifest.id });
      }
    }
    return out;
  }

  getAutomationSinks(): Array<BabelAutomationSinkContribution & { moduleId: string }> {
    const out: Array<BabelAutomationSinkContribution & { moduleId: string }> = [];
    for (const rec of this.records.values()) {
      if (!rec.enabled) continue;
      for (const sink of rec.automationSinks) {
        out.push({ ...sink, moduleId: rec.manifest.id });
      }
    }
    return out;
  }

  private toSummary(rec: LoadedModuleRecord): ModuleSummary {
    const rawSettings = this.stateStore.getSettings(rec.manifest.id);
    const sanitizedSettings: Record<string, string | boolean | number> = {};
    for (const field of rec.manifest.settingsSchema ?? []) {
      const val = rawSettings[field.key];
      if (field.type === "secret") {
        sanitizedSettings[field.key] = typeof val === "string" && val.length > 0 ? "••••••••" : "";
      } else if (val !== undefined) {
        sanitizedSettings[field.key] = val;
      } else if (field.defaultValue !== undefined) {
        sanitizedSettings[field.key] = field.defaultValue;
      }
    }

    return {
      id: rec.manifest.id,
      name: rec.manifest.name,
      version: rec.manifest.version,
      description: rec.manifest.description,
      author: rec.manifest.author,
      homepage: rec.manifest.homepage,
      source: rec.source,
      installPath: rec.installPath,
      enabled: rec.enabled,
      capabilities: rec.manifest.capabilities,
      permissions: rec.manifest.permissions ?? [],
      settingsSchema: rec.manifest.settingsSchema ?? [],
      settingsValues: sanitizedSettings,
      toolCount: rec.tools.length,
      sourceCount: rec.knowledgeSources.length,
      packItemCount: rec.libraryPacks.reduce((acc, p) => acc + p.items.length, 0),
      error: rec.error
    };
  }

  listSummaries(): ModuleSummary[] {
    return Array.from(this.records.values()).map((r) => this.toSummary(r));
  }
}
