import crypto from "node:crypto";
import fs from "node:fs";
import type { DatabaseSync } from "node:sqlite";
import type {
  AutomationRun,
  AutomationSpec,
  AutomationTriggerKind,
  EffortLevel,
  PermissionMode
} from "@babel-harness/contracts";
import type { BabelModuleHost } from "@babel-harness/sdk";

interface AutomationRow {
  id: string;
  name: string;
  description: string;
  enabled: number;
  trigger_kind: string;
  trigger_config_json: string;
  prompt: string;
  workspace_dir: string;
  node_id: string;
  model_id: string;
  effort: string;
  permission_mode: string;
  library_pack_ids_json: string;
  knowledge_source_ids_json: string;
  sink_ids_json: string;
  last_run_at: string | null;
  last_run_status: string;
  created_at: string;
  updated_at: string;
}

interface AutomationRunRow {
  id: string;
  automation_id: string;
  trigger_reason: string;
  status: string;
  node_id: string;
  model_id: string;
  output_text: string;
  error_text: string | null;
  started_at: string;
  finished_at: string | null;
  duration_ms: number | null;
}

export function matchesCronField(field: string, value: number): boolean {
  const clean = field.trim();
  if (clean === "*") return true;
  for (const part of clean.split(",")) {
    const stepParts = part.split("/");
    const base = stepParts[0];
    const step = stepParts[1] ? Number.parseInt(stepParts[1], 10) : 1;
    if (!Number.isFinite(step) || step <= 0) continue;

    if (base === "*") {
      if (value % step === 0) return true;
      continue;
    }
    if (base.includes("-")) {
      const [lo, hi] = base.split("-").map((n) => Number.parseInt(n, 10));
      if (value >= lo && value <= hi && (value - lo) % step === 0) return true;
      continue;
    }
    const exact = Number.parseInt(base, 10);
    if (Number.isFinite(exact) && exact === value) return true;
  }
  return false;
}

export function matchesCronExpression(expr: string, date: Date): boolean {
  const fields = expr.trim().split(/\s+/);
  if (fields.length !== 5) return false;
  return (
    matchesCronField(fields[0], date.getMinutes()) &&
    matchesCronField(fields[1], date.getHours()) &&
    matchesCronField(fields[2], date.getDate()) &&
    matchesCronField(fields[3], date.getMonth() + 1) &&
    matchesCronField(fields[4], date.getDay())
  );
}

export type AutomationExecutor = (spec: AutomationSpec) => Promise<{ ok: boolean; outputText: string; errorText?: string }>;

export class AutomationService {
  private tickTimer: NodeJS.Timeout | null = null;
  private readonly watchers = new Map<string, fs.FSWatcher>();
  private readonly lastIntervalFire = new Map<string, number>();
  private lastCronMinuteKey = "";

  constructor(
    private readonly db: DatabaseSync,
    private readonly moduleHost: BabelModuleHost,
    private readonly executor: AutomationExecutor
  ) {}

  private rowToSpec(row: AutomationRow): AutomationSpec {
    const safeParse = <T>(raw: string, fallback: T): T => {
      try {
        return JSON.parse(raw) as T;
      } catch {
        return fallback;
      }
    };
    return {
      id: row.id,
      name: row.name,
      description: row.description,
      enabled: row.enabled === 1,
      triggerKind: row.trigger_kind as AutomationTriggerKind,
      triggerConfig: safeParse<Record<string, unknown>>(row.trigger_config_json, {}),
      prompt: row.prompt,
      workspaceDir: row.workspace_dir,
      nodeId: row.node_id,
      modelId: row.model_id,
      effort: row.effort as EffortLevel,
      permissionMode: row.permission_mode as PermissionMode,
      libraryPackIds: safeParse<string[]>(row.library_pack_ids_json, []),
      knowledgeSourceIds: safeParse<string[]>(row.knowledge_source_ids_json, []),
      sinkIds: safeParse<string[]>(row.sink_ids_json, []),
      lastRunAt: row.last_run_at,
      lastRunStatus: row.last_run_status as AutomationSpec["lastRunStatus"],
      createdAt: row.created_at,
      updatedAt: row.updated_at
    };
  }

  list(): AutomationSpec[] {
    const rows = this.db.prepare("SELECT * FROM automations ORDER BY created_at DESC").all() as unknown as AutomationRow[];
    return rows.map((r) => this.rowToSpec(r));
  }

  getById(id: string): AutomationSpec | null {
    const row = this.db.prepare("SELECT * FROM automations WHERE id = ?").get(id) as unknown as AutomationRow | undefined;
    return row ? this.rowToSpec(row) : null;
  }

  listRuns(automationId?: string): AutomationRun[] {
    const rows = (
      automationId
        ? this.db.prepare("SELECT * FROM automation_runs WHERE automation_id = ? ORDER BY started_at DESC LIMIT 40").all(automationId)
        : this.db.prepare("SELECT * FROM automation_runs ORDER BY started_at DESC LIMIT 60").all()
    ) as unknown as AutomationRunRow[];
    return rows.map((r) => ({
      id: r.id,
      automationId: r.automation_id,
      triggerReason: r.trigger_reason,
      status: r.status as AutomationRun["status"],
      nodeId: r.node_id,
      modelId: r.model_id,
      outputText: r.output_text,
      errorText: r.error_text,
      startedAt: r.started_at,
      finishedAt: r.finished_at,
      durationMs: r.duration_ms
    }));
  }

  upsert(input: {
    id?: string;
    name: string;
    description?: string;
    enabled?: boolean;
    triggerKind: AutomationTriggerKind;
    triggerConfig?: Record<string, unknown>;
    prompt: string;
    workspaceDir?: string;
    nodeId?: string;
    modelId: string;
    effort?: EffortLevel;
    permissionMode?: PermissionMode;
    libraryPackIds?: string[];
    knowledgeSourceIds?: string[];
    sinkIds?: string[];
  }): AutomationSpec {
    const now = new Date().toISOString();
    const id = input.id?.trim() || `auto_${crypto.randomBytes(5).toString("hex")}`;
    const existing = this.getById(id);

    this.db
      .prepare(`
        INSERT INTO automations (
          id, name, description, enabled, trigger_kind, trigger_config_json, prompt,
          workspace_dir, node_id, model_id, effort, permission_mode,
          library_pack_ids_json, knowledge_source_ids_json, sink_ids_json,
          last_run_at, last_run_status, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          name = excluded.name,
          description = excluded.description,
          enabled = excluded.enabled,
          trigger_kind = excluded.trigger_kind,
          trigger_config_json = excluded.trigger_config_json,
          prompt = excluded.prompt,
          workspace_dir = excluded.workspace_dir,
          node_id = excluded.node_id,
          model_id = excluded.model_id,
          effort = excluded.effort,
          permission_mode = excluded.permission_mode,
          library_pack_ids_json = excluded.library_pack_ids_json,
          knowledge_source_ids_json = excluded.knowledge_source_ids_json,
          sink_ids_json = excluded.sink_ids_json,
          updated_at = excluded.updated_at
      `)
      .run(
        id,
        input.name.trim(),
        input.description?.trim() ?? existing?.description ?? "",
        (input.enabled ?? existing?.enabled ?? true) ? 1 : 0,
        input.triggerKind,
        JSON.stringify(input.triggerConfig ?? existing?.triggerConfig ?? {}),
        input.prompt.trim(),
        input.workspaceDir ?? existing?.workspaceDir ?? "",
        input.nodeId?.trim() || existing?.nodeId || "local",
        input.modelId.trim(),
        input.effort ?? existing?.effort ?? "medium",
        input.permissionMode ?? existing?.permissionMode ?? "ask",
        JSON.stringify(input.libraryPackIds ?? existing?.libraryPackIds ?? []),
        JSON.stringify(input.knowledgeSourceIds ?? existing?.knowledgeSourceIds ?? []),
        JSON.stringify(input.sinkIds ?? existing?.sinkIds ?? []),
        existing?.lastRunAt ?? null,
        existing?.lastRunStatus ?? "idle",
        existing?.createdAt ?? now,
        now
      );

    this.refreshWatchers();
    return this.getById(id)!;
  }

  delete(id: string): boolean {
    const changed = this.db.prepare("DELETE FROM automations WHERE id = ?").run(id).changes > 0;
    this.refreshWatchers();
    return changed;
  }

  async runNow(automationId: string, triggerReason = "manual"): Promise<AutomationRun> {
    const spec = this.getById(automationId);
    if (!spec) throw new Error(`Automation not found: ${automationId}`);

    const runId = `run_${crypto.randomBytes(6).toString("hex")}`;
    const startedAt = new Date().toISOString();
    const startMs = Date.now();

    this.db
      .prepare("UPDATE automations SET last_run_status = 'running', last_run_at = ?, updated_at = ? WHERE id = ?")
      .run(startedAt, startedAt, spec.id);
    this.db
      .prepare(`
        INSERT INTO automation_runs (id, automation_id, trigger_reason, status, node_id, model_id, output_text, started_at)
        VALUES (?, ?, ?, 'running', ?, ?, '', ?)
      `)
      .run(runId, spec.id, triggerReason, spec.nodeId, spec.modelId, startedAt);

    let status: "succeeded" | "failed" = "succeeded";
    let outputText = "";
    let errorText: string | null = null;

    try {
      const res = await this.executor(spec);
      status = res.ok ? "succeeded" : "failed";
      outputText = res.outputText;
      errorText = res.errorText ?? null;
    } catch (err) {
      status = "failed";
      errorText = err instanceof Error ? err.message : String(err);
    }

    const finishedAt = new Date().toISOString();
    const durationMs = Date.now() - startMs;

    this.db
      .prepare("UPDATE automation_runs SET status = ?, output_text = ?, error_text = ?, finished_at = ?, duration_ms = ? WHERE id = ?")
      .run(status, outputText, errorText, finishedAt, durationMs, runId);
    this.db
      .prepare("UPDATE automations SET last_run_status = ?, last_run_at = ?, updated_at = ? WHERE id = ?")
      .run(status, finishedAt, finishedAt, spec.id);

    // Fan out to configured modular automation sinks
    if (spec.sinkIds.length > 0) {
      const sinks = this.moduleHost.getAutomationSinks().filter((s) => spec.sinkIds.includes(s.id));
      await Promise.all(
        sinks.map((sink) =>
          sink
            .deliver(
              {
                automationId: spec.id,
                automationName: spec.name,
                runId,
                status,
                nodeId: spec.nodeId,
                modelId: spec.modelId,
                outputText,
                errorText,
                durationMs
              },
              { getSetting: this.moduleHost.getSettingGetter(sink.moduleId) }
            )
            .catch(() => {})
        )
      );
    }

    return this.listRuns(spec.id).find((r) => r.id === runId)!;
  }

  startScheduler(): void {
    if (this.tickTimer) return;
    this.refreshWatchers();
    this.tickTimer = setInterval(() => {
      const now = new Date();
      const minuteKey = `${now.getFullYear()}-${now.getMonth()}-${now.getDate()}-${now.getHours()}-${now.getMinutes()}`;
      const cronEligible = minuteKey !== this.lastCronMinuteKey;
      if (cronEligible) this.lastCronMinuteKey = minuteKey;

      for (const spec of this.list()) {
        if (!spec.enabled || spec.lastRunStatus === "running") continue;

        if (spec.triggerKind === "cron" && cronEligible) {
          const expr = typeof spec.triggerConfig.expression === "string" ? spec.triggerConfig.expression : "";
          if (expr && matchesCronExpression(expr, now)) {
            void this.runNow(spec.id, `cron:${expr}`);
          }
        } else if (spec.triggerKind === "interval") {
          const minutes = Number(spec.triggerConfig.intervalMinutes ?? 60);
          const intervalMs = Math.max(60_000, minutes * 60_000);
          const last = this.lastIntervalFire.get(spec.id) ?? 0;
          if (Date.now() - last >= intervalMs) {
            this.lastIntervalFire.set(spec.id, Date.now());
            void this.runNow(spec.id, `interval:${minutes}m`);
          }
        }
      }
    }, 15_000);
  }

  private refreshWatchers(): void {
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();

    for (const spec of this.list()) {
      if (!spec.enabled || spec.triggerKind !== "file-watch") continue;
      const watchDir = typeof spec.triggerConfig.path === "string" ? spec.triggerConfig.path : spec.workspaceDir;
      if (!watchDir || !fs.existsSync(watchDir)) continue;
      let debounce: NodeJS.Timeout | null = null;
      try {
        const watcher = fs.watch(watchDir, { recursive: false }, (_event, filename) => {
          if (debounce) clearTimeout(debounce);
          debounce = setTimeout(() => {
            void this.runNow(spec.id, `file-watch:${filename ?? "change"}`);
          }, 1500);
        });
        this.watchers.set(spec.id, watcher);
      } catch {
        // ignore unsupported directory watches
      }
    }
  }

  stop(): void {
    if (this.tickTimer) {
      clearInterval(this.tickTimer);
      this.tickTimer = null;
    }
    for (const w of this.watchers.values()) w.close();
    this.watchers.clear();
  }
}
