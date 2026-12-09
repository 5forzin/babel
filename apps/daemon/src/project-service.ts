import crypto from "node:crypto";
import path from "node:path";
import type { DatabaseSync } from "node:sqlite";
import type { PermissionMode } from "@babel-harness/contracts";

export interface ProjectRecord {
  id: string;
  name: string;
  rootDir: string;
  nodeId: string;
  defaultModelId: string | null;
  defaultPermissionMode: PermissionMode | null;
  instructions: string;
  libraryPackIds: string[];
  color: string | null;
  createdAt: string;
  updatedAt: string;
}

function normalizeDirKey(dir: string): string {
  return dir.trim().replace(/[\\/]+$/, "").toLowerCase();
}

export class ProjectService {
  constructor(private readonly db: DatabaseSync) {}

  private rowToProject(row: Record<string, unknown>): ProjectRecord {
    let packs: string[] = [];
    try {
      packs = JSON.parse(String(row.library_pack_ids_json || "[]")) as string[];
    } catch {
      packs = [];
    }
    return {
      id: String(row.id),
      name: String(row.name),
      rootDir: String(row.root_dir),
      nodeId: String(row.node_id || "local"),
      defaultModelId: row.default_model_id ? String(row.default_model_id) : null,
      defaultPermissionMode: row.default_permission_mode ? (String(row.default_permission_mode) as PermissionMode) : null,
      instructions: String(row.instructions || ""),
      libraryPackIds: Array.isArray(packs) ? packs : [],
      color: row.color ? String(row.color) : null,
      createdAt: String(row.created_at),
      updatedAt: String(row.updated_at)
    };
  }

  listProjects(): ProjectRecord[] {
    const rows = this.db.prepare("SELECT * FROM projects ORDER BY updated_at DESC, name ASC").all() as Array<
      Record<string, unknown>
    >;
    return rows.map((r) => this.rowToProject(r));
  }

  getProject(id: string): ProjectRecord | null {
    const row = this.db.prepare("SELECT * FROM projects WHERE id = ?").get(id) as Record<string, unknown> | undefined;
    return row ? this.rowToProject(row) : null;
  }

  findByDir(dir: string): ProjectRecord | null {
    const target = normalizeDirKey(dir);
    if (!target) return null;
    const all = this.listProjects();
    return all.find((p) => normalizeDirKey(p.rootDir) === target) ?? null;
  }

  ensureProjectForDir(rootDir: string, nodeId = "local"): ProjectRecord | null {
    const clean = rootDir.trim();
    if (!clean) return null;
    const existing = this.findByDir(clean);
    if (existing) return existing;
    const folderName = clean.split(/[/\\]/).filter(Boolean).pop() || path.basename(clean) || "Workspace";
    return this.upsertProject({ name: folderName, rootDir: clean, nodeId });
  }

  upsertProject(input: {
    id?: string;
    name: string;
    rootDir: string;
    nodeId?: string;
    defaultModelId?: string | null;
    defaultPermissionMode?: PermissionMode | null;
    instructions?: string;
    libraryPackIds?: string[];
    color?: string | null;
  }): ProjectRecord {
    const now = new Date().toISOString();
    const cleanDir = input.rootDir.trim();
    const existingById = input.id ? this.getProject(input.id) : null;
    const existingByDir = !existingById ? this.findByDir(cleanDir) : null;
    const existing = existingById ?? existingByDir;
    const id = existing?.id ?? input.id?.trim() ?? `prj_${crypto.randomBytes(5).toString("hex")}`;

    this.db
      .prepare(`
        INSERT INTO projects (
          id, name, root_dir, node_id, default_model_id, default_permission_mode,
          instructions, library_pack_ids_json, color, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          root_dir = excluded.root_dir,
          node_id = excluded.node_id,
          default_model_id = excluded.default_model_id,
          default_permission_mode = excluded.default_permission_mode,
          instructions = excluded.instructions,
          library_pack_ids_json = excluded.library_pack_ids_json,
          color = excluded.color,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.name.trim() || "Project",
        cleanDir,
        input.nodeId ?? existing?.nodeId ?? "local",
        input.defaultModelId !== undefined ? input.defaultModelId : (existing?.defaultModelId ?? null),
        input.defaultPermissionMode !== undefined ? input.defaultPermissionMode : (existing?.defaultPermissionMode ?? null),
        input.instructions !== undefined ? input.instructions : (existing?.instructions ?? ""),
        JSON.stringify(input.libraryPackIds ?? existing?.libraryPackIds ?? []),
        input.color !== undefined ? input.color : (existing?.color ?? null),
        existing?.createdAt ?? now,
        now
      );

    return this.getProject(id)!;
  }

  deleteProject(id: string): boolean {
    this.db.prepare("UPDATE sessions SET project_id = NULL WHERE project_id = ?").run(id);
    return this.db.prepare("DELETE FROM projects WHERE id = ?").run(id).changes > 0;
  }
}
