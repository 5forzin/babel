import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { LibraryItem, LibraryItemKind } from "@babel-harness/contracts";
import type { BabelLibraryPackContribution } from "@babel-harness/sdk";

interface LibraryRow {
  id: string;
  pack_id: string;
  title: string;
  description: string;
  kind: string;
  language: string;
  framework: string;
  tags_json: string;
  code: string;
  usage_notes: string;
  dependencies_json: string;
  source_ref: string | null;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const IMPORT_EXTS = new Set([".tsx", ".ts", ".jsx", ".js", ".css", ".vue", ".svelte", ".html", ".py", ".sh", ".md"]);

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .replace(/["'*^():-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

export class LibraryService {
  constructor(private readonly db: DatabaseSync) {}

  private rowToItem(row: LibraryRow): LibraryItem {
    let tags: string[] = [];
    let dependencies: string[] = [];
    try {
      tags = JSON.parse(row.tags_json) as string[];
    } catch {
      tags = [];
    }
    try {
      dependencies = JSON.parse(row.dependencies_json) as string[];
    } catch {
      dependencies = [];
    }
    return {
      id: row.id,
      packId: row.pack_id,
      title: row.title,
      description: row.description,
      kind: row.kind as LibraryItemKind,
      language: row.language,
      framework: row.framework,
      tags,
      code: row.code,
      usageNotes: row.usage_notes,
      dependencies,
      sourceRef: row.source_ref,
      enabled: row.enabled === 1,
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  seedPacks(packs: BabelLibraryPackContribution[]): void {
    const now = new Date().toISOString();
    const stmt = this.db.prepare(`
      INSERT OR IGNORE INTO library_items (
        id, pack_id, title, description, kind, language, framework,
        tags_json, tags_text, code, usage_notes, dependencies_json, source_ref, enabled, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)
    `);

    for (const pack of packs) {
      for (const item of pack.items) {
        stmt.run(
          item.id,
          pack.id,
          item.title,
          item.description,
          item.kind ?? "component",
          item.language,
          item.framework,
          JSON.stringify(item.tags),
          item.tags.join(" "),
          item.code,
          item.usageNotes ?? "",
          JSON.stringify(item.dependencies ?? []),
          item.sourceRef ?? null,
          now,
          now
        );
      }
    }
  }

  list(options?: { packId?: string; tag?: string; enabledOnly?: boolean }): LibraryItem[] {
    let sql = "SELECT * FROM library_items WHERE 1=1";
    const params: Array<string | number> = [];
    if (options?.packId) {
      sql += " AND pack_id = ?";
      params.push(options.packId);
    }
    if (options?.enabledOnly) {
      sql += " AND enabled = 1";
    }
    // Items written in the same instant, such as the seeded packs, share `updated_at`; the id
    // settles their order.
    sql += " ORDER BY updated_at DESC, id ASC LIMIT 300";

    const rows = this.db.prepare(sql).all(...params) as unknown as LibraryRow[];
    let items = rows.map((r) => this.rowToItem(r));
    if (options?.tag) {
      const target = options.tag.toLowerCase();
      items = items.filter((i) => i.tags.some((t) => t.toLowerCase() === target));
    }
    return items;
  }

  getById(id: string): LibraryItem | null {
    const row = this.db.prepare("SELECT * FROM library_items WHERE id = ?").get(id) as unknown as LibraryRow | undefined;
    return row ? this.rowToItem(row) : null;
  }

  upsert(input: {
    id?: string;
    packId?: string;
    title: string;
    description?: string;
    kind?: LibraryItemKind;
    language?: string;
    framework?: string;
    tags?: string[];
    code: string;
    usageNotes?: string;
    dependencies?: string[];
    sourceRef?: string | null;
    enabled?: boolean;
  }): LibraryItem {
    const now = new Date().toISOString();
    const id = input.id?.trim() || `lib_${crypto.randomBytes(6).toString("hex")}`;
    const existing = this.getById(id);
    const tags = Array.from(new Set((input.tags ?? existing?.tags ?? []).map((t) => t.trim().toLowerCase()).filter(Boolean)));

    this.db
      .prepare(`
        INSERT INTO library_items (
          id, pack_id, title, description, kind, language, framework,
          tags_json, tags_text, code, usage_notes, dependencies_json, source_ref, enabled, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          pack_id = excluded.pack_id,
          title = excluded.title,
          description = excluded.description,
          kind = excluded.kind,
          language = excluded.language,
          framework = excluded.framework,
          tags_json = excluded.tags_json,
          tags_text = excluded.tags_text,
          code = excluded.code,
          usage_notes = excluded.usage_notes,
          dependencies_json = excluded.dependencies_json,
          source_ref = excluded.source_ref,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.packId?.trim() || existing?.packId || "user-library",
        input.title.trim(),
        input.description?.trim() ?? existing?.description ?? "",
        input.kind ?? existing?.kind ?? "component",
        input.language?.trim() || existing?.language || "tsx",
        input.framework?.trim() || existing?.framework || "react",
        JSON.stringify(tags),
        tags.join(" "),
        input.code,
        input.usageNotes?.trim() ?? existing?.usageNotes ?? "",
        JSON.stringify(input.dependencies ?? existing?.dependencies ?? []),
        input.sourceRef !== undefined ? input.sourceRef : existing?.sourceRef ?? null,
        (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
        existing?.createdAt ?? now,
        now
      );

    return this.getById(id)!;
  }

  delete(id: string): boolean {
    return this.db.prepare("DELETE FROM library_items WHERE id = ?").run(id).changes > 0;
  }

  search(query: string, options?: { packId?: string; limit?: number }): LibraryItem[] {
    const limit = Math.min(25, Math.max(1, options?.limit ?? 8));
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) {
      return this.list({ packId: options?.packId, enabledOnly: true }).slice(0, limit);
    }

    const sql = options?.packId
      ? `
        SELECT li.* FROM library_fts f
        JOIN library_items li ON li.rowid = f.rowid
        WHERE library_fts MATCH ? AND li.enabled = 1 AND li.pack_id = ?
        ORDER BY bm25(library_fts, 10.0, 5.0, 6.0, 4.0, 2.0, 1.0)
        LIMIT ?
      `
      : `
        SELECT li.* FROM library_fts f
        JOIN library_items li ON li.rowid = f.rowid
        WHERE library_fts MATCH ? AND li.enabled = 1
        ORDER BY bm25(library_fts, 10.0, 5.0, 6.0, 4.0, 2.0, 1.0)
        LIMIT ?
      `;

    const rows = (
      options?.packId
        ? this.db.prepare(sql).all(ftsQuery, options.packId, limit)
        : this.db.prepare(sql).all(ftsQuery, limit)
    ) as unknown as LibraryRow[];

    return rows.map((r) => this.rowToItem(r));
  }

  importFolder(folderPath: string, options?: { packId?: string; framework?: string; tags?: string[] }): {
    importedCount: number;
    items: LibraryItem[];
  } {
    const root = path.resolve(folderPath);
    if (!fs.existsSync(root) || !fs.statSync(root).isDirectory()) {
      throw new Error(`Folder does not exist: ${root}`);
    }

    const packId = options?.packId?.trim() || `folder:${path.basename(root)}`;
    const imported: LibraryItem[] = [];

    const walk = (dir: string, depth: number) => {
      if (depth > 4 || imported.length >= 100) return;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        if (entry.name.startsWith(".") || entry.name === "node_modules" || entry.name === "dist") continue;
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) {
          walk(full, depth + 1);
        } else if (entry.isFile()) {
          const ext = path.extname(entry.name).toLowerCase();
          if (!IMPORT_EXTS.has(ext)) continue;
          const stat = fs.statSync(full);
          if (stat.size === 0 || stat.size > 120_000) continue;
          const code = fs.readFileSync(full, "utf8");
          const rel = path.relative(root, full).replace(/\\/g, "/");
          const title = path.basename(entry.name, ext).replace(/[-_]+/g, " ");
          const item = this.upsert({
            id: `imp_${crypto.createHash("sha1").update(`${packId}:${rel}`).digest("hex").slice(0, 12)}`,
            packId,
            title,
            description: `Imported from ${rel}`,
            kind: ext === ".md" ? "reference" : "component",
            language: ext.slice(1) || "txt",
            framework: options?.framework || (ext === ".tsx" || ext === ".jsx" ? "react" : ext.slice(1)),
            tags: [...(options?.tags ?? []), ext.slice(1), ...rel.split("/").slice(0, -1)].filter(Boolean),
            code,
            sourceRef: full
          });
          imported.push(item);
        }
      }
    };
    walk(root, 0);
    return { importedCount: imported.length, items: imported };
  }

  /**
   * Compact manifest injected into the agent system context (~120 tokens) so the agent
   * knows it can call `babel_library_search` / `babel_library_get` to reuse curated components.
   * `formatToolName` renders the name under which the model reaches a tool, for a runtime that
   * calls Babel's tools under other names than Babel's own.
   */
  buildPromptManifest(activePackIds?: string[], formatToolName: (name: string) => string = (name) => name): string {
    const items = this.list({ enabledOnly: true }).filter(
      (i) => !activePackIds || activePackIds.length === 0 || activePackIds.includes(i.packId)
    );
    if (items.length === 0) return "";
    const packCounts = new Map<string, number>();
    const tagCounts = new Map<string, number>();
    for (const item of items) {
      packCounts.set(item.packId, (packCounts.get(item.packId) ?? 0) + 1);
      for (const tag of item.tags) {
        tagCounts.set(tag, (tagCounts.get(tag) ?? 0) + 1);
      }
    }
    // The manifest is part of the system prompt, which providers cache by prefix. Its text follows
    // from the set of items alone, not from the order in which they were last edited: editing an
    // item reorders the rows but leaves the manifest as it was.
    const byName = (a: string, b: string): number => (a < b ? -1 : a > b ? 1 : 0);
    const topTags = Array.from(tagCounts.entries())
      .sort((a, b) => b[1] - a[1] || byName(a[0], b[0]))
      .slice(0, 16)
      .map(([t]) => t)
      .join(", ");
    const packList = Array.from(packCounts.entries())
      .sort((a, b) => byName(a[0], b[0]))
      .map(([p, c]) => `${p} (${c})`)
      .join(", ");

    return [
      `[Babel Living Library]`,
      `The user maintains ${items.length} curated reusable components/patterns across packs: ${packList}.`,
      `Top tags: ${topTags}.`,
      `Whenever building UI, components, templates, or domain patterns, call \`${formatToolName("babel_library_search")}\` first and reuse matching curated components via \`${formatToolName("babel_library_get")}\` instead of writing generic boilerplate.`
    ].join("\n");
  }
}
