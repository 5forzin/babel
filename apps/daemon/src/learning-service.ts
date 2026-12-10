import crypto from "node:crypto";
import type { DatabaseSync } from "node:sqlite";
import type { PlaybookRule, PlaybookScope, ToolLearningNote } from "@babel-harness/contracts";

interface PlaybookRow {
  id: string;
  title: string;
  rule: string;
  scope: string;
  scope_target: string | null;
  domain: string | null;
  enabled: number;
  source_message_id: string | null;
  created_at: string;
  updated_at: string;
}

interface ToolNoteRow {
  id: string;
  tool_name: string;
  note: string;
  example_input: string | null;
  success_count: number;
  enabled: number;
  created_at: string;
  updated_at: string;
}

const PROMPT_PLAYBOOK_LIMIT = 20;
const PROMPT_TOOL_NOTE_LIMIT = 15;
const PLAYBOOK_SCOPE_ORDER: Record<PlaybookScope, number> = { global: 0, workspace: 1, domain: 2 };

function normalizeScopeDir(dir: string): string {
  const unified = dir.trim().replace(/\\/g, "/").replace(/\/+$/, "");
  // Windows paths (drive letter or UNC) compare case-insensitively; POSIX paths do not.
  return /^[a-z]:\//i.test(unified) || unified.startsWith("//") ? unified.toLowerCase() : unified;
}

/**
 * True when `workspaceDir` is the directory a workspace-scoped playbook targets, or lies inside it.
 * Comparison is by whole path segments, so "/work/app" never matches "/work/app-client".
 */
export function isWorkspaceInScope(workspaceDir: string, scopeTarget: string): boolean {
  if (!scopeTarget.trim()) return false;
  const scope = normalizeScopeDir(scopeTarget);
  const workspace = normalizeScopeDir(workspaceDir);
  return workspace === scope || workspace.startsWith(`${scope}/`);
}

function byCreationOrder(a: { createdAt: string; id: string }, b: { createdAt: string; id: string }): number {
  if (a.createdAt !== b.createdAt) return a.createdAt < b.createdAt ? -1 : 1;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export class LearningService {
  constructor(private readonly db: DatabaseSync) {}

  listPlaybooks(): PlaybookRule[] {
    const rows = this.db.prepare("SELECT * FROM playbooks ORDER BY updated_at DESC").all() as unknown as PlaybookRow[];
    return rows.map((r) => ({
      id: r.id,
      title: r.title,
      rule: r.rule,
      scope: r.scope as PlaybookScope,
      scopeTarget: r.scope_target,
      domain: r.domain,
      enabled: r.enabled === 1,
      sourceMessageId: r.source_message_id,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  upsertPlaybook(input: {
    id?: string;
    title: string;
    rule: string;
    scope?: PlaybookScope;
    scopeTarget?: string | null;
    domain?: string | null;
    enabled?: boolean;
    sourceMessageId?: string | null;
  }): PlaybookRule {
    const now = new Date().toISOString();
    const id = input.id?.trim() || `pb_${crypto.randomBytes(6).toString("hex")}`;
    const existing = this.listPlaybooks().find((p) => p.id === id);

    this.db
      .prepare(`
        INSERT INTO playbooks (id, title, rule, scope, scope_target, domain, enabled, source_message_id, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          rule = excluded.rule,
          scope = excluded.scope,
          scope_target = excluded.scope_target,
          domain = excluded.domain,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.title.trim(),
        input.rule.trim(),
        input.scope ?? existing?.scope ?? "global",
        input.scopeTarget !== undefined ? input.scopeTarget : existing?.scopeTarget ?? null,
        input.domain !== undefined ? input.domain : existing?.domain ?? null,
        (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
        input.sourceMessageId ?? existing?.sourceMessageId ?? null,
        existing?.createdAt ?? now,
        now
      );

    return this.listPlaybooks().find((p) => p.id === id)!;
  }

  deletePlaybook(id: string): boolean {
    return this.db.prepare("DELETE FROM playbooks WHERE id = ?").run(id).changes > 0;
  }

  listToolNotes(toolName?: string): ToolLearningNote[] {
    const rows = (
      toolName
        ? this.db.prepare("SELECT * FROM tool_notes WHERE tool_name = ? ORDER BY success_count DESC, updated_at DESC").all(toolName)
        : this.db.prepare("SELECT * FROM tool_notes ORDER BY success_count DESC, updated_at DESC LIMIT 200").all()
    ) as unknown as ToolNoteRow[];

    return rows.map((r) => ({
      id: r.id,
      toolName: r.tool_name,
      note: r.note,
      exampleInput: r.example_input,
      successCount: r.success_count,
      enabled: r.enabled === 1,
      createdAt: r.created_at,
      updatedAt: r.updated_at
    }));
  }

  upsertToolNote(input: {
    id?: string;
    toolName: string;
    note: string;
    exampleInput?: string | null;
    enabled?: boolean;
  }): ToolLearningNote {
    const now = new Date().toISOString();
    const id = input.id?.trim() || `tn_${crypto.randomBytes(6).toString("hex")}`;
    const existing = this.listToolNotes().find((n) => n.id === id);

    this.db
      .prepare(`
        INSERT INTO tool_notes (id, tool_name, note, example_input, success_count, enabled, origin, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, 'manual', ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          tool_name = excluded.tool_name,
          note = excluded.note,
          example_input = excluded.example_input,
          enabled = excluded.enabled,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.toolName.trim(),
        input.note.trim(),
        input.exampleInput !== undefined ? input.exampleInput : existing?.exampleInput ?? null,
        existing?.successCount ?? 1,
        (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
        existing?.createdAt ?? now,
        now
      );

    return this.listToolNotes().find((n) => n.id === id)!;
  }

  recordSuccessfulToolExample(toolName: string, argsSummary: string): void {
    const clean = argsSummary.trim().slice(0, 260);
    if (!clean) return;
    const existing = this.db
      .prepare("SELECT id, success_count FROM tool_notes WHERE tool_name = ? AND example_input = ?")
      .get(toolName, clean) as { id: string; success_count: number } | undefined;
    const now = new Date().toISOString();
    if (existing) {
      this.db
        .prepare("UPDATE tool_notes SET success_count = ?, updated_at = ? WHERE id = ?")
        .run(existing.success_count + 1, now, existing.id);
    } else {
      // Keep auto-learned examples compact (max 3 per tool)
      const countRow = this.db
        .prepare("SELECT COUNT(*) as c FROM tool_notes WHERE tool_name = ?")
        .get(toolName) as { c: number };
      if ((countRow?.c ?? 0) < 3) {
        this.db
          .prepare(`
            INSERT INTO tool_notes (id, tool_name, note, example_input, success_count, enabled, origin, created_at, updated_at)
            VALUES (?, ?, ?, ?, 1, 1, 'auto', ?, ?)
          `)
          .run(`tn_${crypto.randomBytes(6).toString("hex")}`, toolName, `Verified call pattern for ${toolName}`, clean, now, now);
      }
    }
  }

  deleteToolNote(id: string): boolean {
    return this.db.prepare("DELETE FROM tool_notes WHERE id = ?").run(id).changes > 0;
  }

  /**
   * System-prompt context made only of rules a user wrote on purpose: enabled playbooks that apply
   * to `workspaceDir` and manually authored tool notes. Call examples recorded automatically from
   * tool runs are never included, because they hold raw arguments from unrelated projects. The
   * output depends on rule content and creation order alone (not on usage counters or update
   * times), so an unchanged rule set always renders byte-identical text for provider prompt caches.
   * `activeToolNames` are Babel's own tool names; `formatToolName` renders the name under which the
   * model reaches a tool, for a runtime that calls Babel's tools under other names.
   */
  buildPromptContext(
    workspaceDir: string,
    activeToolNames: string[],
    formatToolName: (name: string) => string = (name) => name
  ): string {
    const sections: string[] = [];
    const playbooks = this.listPlaybooks()
      .filter((p) => {
        if (!p.enabled) return false;
        if (p.scope === "workspace") return Boolean(p.scopeTarget) && isWorkspaceInScope(workspaceDir, p.scopeTarget!);
        return p.scope === "global" || p.scope === "domain";
      })
      .sort((a, b) => PLAYBOOK_SCOPE_ORDER[a.scope] - PLAYBOOK_SCOPE_ORDER[b.scope] || byCreationOrder(a, b));

    if (playbooks.length > 0) {
      const lines = playbooks
        .slice(0, PROMPT_PLAYBOOK_LIMIT)
        .map((p) => `- (${p.scope}${p.domain ? `/${p.domain}` : ""}) ${p.title}: ${p.rule}`);
      if (playbooks.length > PROMPT_PLAYBOOK_LIMIT) {
        lines.push(`- (${playbooks.length - PROMPT_PLAYBOOK_LIMIT} more playbooks omitted: only the first ${PROMPT_PLAYBOOK_LIMIT} are included)`);
      }
      sections.push(`[Babel Learned Playbooks]\n${lines.join("\n")}`);
    }

    if (activeToolNames.length > 0) {
      const toolSet = new Set(activeToolNames);
      const rows = this.db
        .prepare("SELECT * FROM tool_notes WHERE origin = 'manual' AND enabled = 1 ORDER BY tool_name ASC, created_at ASC, id ASC")
        .all() as unknown as ToolNoteRow[];
      const notes = rows.filter((r) => toolSet.has(r.tool_name));
      if (notes.length > 0) {
        const lines = notes
          .slice(0, PROMPT_TOOL_NOTE_LIMIT)
          .map((n) => `- ${formatToolName(n.tool_name)}: ${n.note}${n.example_input ? ` (example: ${n.example_input})` : ""}`);
        if (notes.length > PROMPT_TOOL_NOTE_LIMIT) {
          lines.push(`- (${notes.length - PROMPT_TOOL_NOTE_LIMIT} more tool notes omitted: only the first ${PROMPT_TOOL_NOTE_LIMIT} are included)`);
        }
        sections.push(`[Babel Learned Tool Usage Notes]\n${lines.join("\n")}`);
      }
    }

    return sections.join("\n\n");
  }
}
