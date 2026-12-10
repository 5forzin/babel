import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { BabelPlan, CloudAccount, CloudRegistryItem } from "@babel-harness/contracts";

export const PLAN_ENTITLEMENTS: Record<
  BabelPlan,
  {
    label: string;
    monthlyUsd: number;
    relayNodeLimit: number;
    cloudSyncEnabled: boolean;
    cloudAutomationsEnabled: boolean;
    voiceEnabled: boolean;
    registryRank: number;
  }
> = {
  free: {
    label: "Local (Free)",
    monthlyUsd: 0,
    relayNodeLimit: 0,
    cloudSyncEnabled: false,
    cloudAutomationsEnabled: false,
    voiceEnabled: false,
    registryRank: 0
  },
  plus: {
    label: "Babel Plus",
    monthlyUsd: 9,
    relayNodeLimit: 5,
    cloudSyncEnabled: true,
    cloudAutomationsEnabled: false,
    voiceEnabled: true,
    registryRank: 1
  },
  pro: {
    label: "Babel Pro",
    monthlyUsd: 24,
    relayNodeLimit: 999,
    cloudSyncEnabled: true,
    cloudAutomationsEnabled: true,
    voiceEnabled: true,
    registryRank: 2
  }
};

export function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString("hex");
  const derived = crypto.scryptSync(password, salt, 64).toString("hex");
  return `scrypt$${salt}$${derived}`;
}

export function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split("$");
  if (parts.length !== 3 || parts[0] !== "scrypt") return false;
  const [, salt, expectedHex] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(expectedHex, "hex");
  return derived.length === expected.length && crypto.timingSafeEqual(derived, expected);
}

export function hashToken(token: string): string {
  return crypto.createHash("sha256").update(token).digest("hex");
}

export function openCloudDatabase(sqlitePath: string): DatabaseSync {
  fs.mkdirSync(path.dirname(sqlitePath), { recursive: true });
  const db = new DatabaseSync(sqlitePath);
  db.exec("PRAGMA journal_mode = WAL;");
  db.exec("PRAGMA foreign_keys = ON;");
  db.exec("PRAGMA busy_timeout = 5000;");

  db.exec(`
    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT NOT NULL,
      password_hash TEXT NOT NULL,
      role TEXT NOT NULL DEFAULT 'user',
      plan TEXT NOT NULL DEFAULT 'free',
      stripe_customer_id TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_tokens (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      label TEXT NOT NULL DEFAULT 'desktop',
      expires_at TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS invite_codes (
      code TEXT PRIMARY KEY,
      plan TEXT NOT NULL,
      max_uses INTEGER NOT NULL DEFAULT 1,
      used_count INTEGER NOT NULL DEFAULT 0,
      created_by TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS registry_items (
      id TEXT PRIMARY KEY,
      slug TEXT UNIQUE NOT NULL,
      pack_id TEXT NOT NULL DEFAULT 'babel-official',
      title TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL DEFAULT 'component',
      language TEXT NOT NULL DEFAULT 'tsx',
      framework TEXT NOT NULL DEFAULT 'react',
      tags_json TEXT NOT NULL DEFAULT '[]',
      tags_text TEXT NOT NULL DEFAULT '',
      code TEXT NOT NULL,
      preview_html TEXT,
      usage_notes TEXT NOT NULL DEFAULT '',
      dependencies_json TEXT NOT NULL DEFAULT '[]',
      required_plan TEXT NOT NULL DEFAULT 'free',
      author_id TEXT,
      author_name TEXT NOT NULL DEFAULT 'Babel',
      downloads INTEGER NOT NULL DEFAULT 0,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE VIRTUAL TABLE IF NOT EXISTS registry_fts USING fts5(
      id UNINDEXED,
      title,
      description,
      tags_text,
      framework,
      usage_notes,
      content='registry_items',
      content_rowid='rowid'
    );

    CREATE TRIGGER IF NOT EXISTS registry_ai AFTER INSERT ON registry_items BEGIN
      INSERT INTO registry_fts(rowid, id, title, description, tags_text, framework, usage_notes)
      VALUES (new.rowid, new.id, new.title, new.description, new.tags_text, new.framework, new.usage_notes);
    END;

    CREATE TRIGGER IF NOT EXISTS registry_ad AFTER DELETE ON registry_items BEGIN
      INSERT INTO registry_fts(registry_fts, rowid, id, title, description, tags_text, framework, usage_notes)
      VALUES ('delete', old.rowid, old.id, old.title, old.description, old.tags_text, old.framework, old.usage_notes);
    END;

    CREATE TRIGGER IF NOT EXISTS registry_au AFTER UPDATE ON registry_items BEGIN
      INSERT INTO registry_fts(registry_fts, rowid, id, title, description, tags_text, framework, usage_notes)
      VALUES ('delete', old.rowid, old.id, old.title, old.description, old.tags_text, old.framework, old.usage_notes);
      INSERT INTO registry_fts(rowid, id, title, description, tags_text, framework, usage_notes)
      VALUES (new.rowid, new.id, new.title, new.description, new.tags_text, new.framework, new.usage_notes);
    END;

    CREATE TABLE IF NOT EXISTS sync_snapshots (
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      namespace TEXT NOT NULL,
      payload_json TEXT NOT NULL,
      revision INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, namespace)
    );

    CREATE TABLE IF NOT EXISTS relay_nodes (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      name TEXT NOT NULL,
      node_token_hash TEXT NOT NULL,
      default_workspace TEXT,
      last_seen_at TEXT,
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS relay_pair_codes (
      code TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
      node_id TEXT NOT NULL REFERENCES relay_nodes(id) ON DELETE CASCADE,
      node_token TEXT NOT NULL,
      default_workspace TEXT,
      expires_at TEXT NOT NULL,
      claimed_at TEXT,
      created_at TEXT NOT NULL
    );
  `);

  seedInitialRegistry(db);
  return db;
}

function seedInitialRegistry(db: DatabaseSync): void {
  const now = new Date().toISOString();
  const seeds = [
    {
      id: "reg_spotlight_card",
      slug: "spotlight-surface-card",
      packId: "babel-studio-ui",
      title: "Spotlight Surface Card",
      description: "Obsidian dark card with smooth 60fps pointer-tracked radial light border and top specular hairline.",
      language: "tsx",
      framework: "react",
      tags: ["react", "tailwind", "card", "spotlight", "landing", "obsidian"],
      requiredPlan: "free",
      usageNotes: "Ideal for feature grids and landing pages. Zero runtime animation dependencies.",
      dependencies: ["react"],
      previewHtml: `<div style="font-family:system-ui;background:#0d0e11;padding:24px;min-height:140px;display:flex;align-items:center;justify-content:center"><div style="width:100%;max-width:340px;border-radius:16px;border:1px solid rgba(255,255,255,0.12);background:radial-gradient(240px circle at 20% 0%,rgba(255,255,255,0.10),#131518 65%);padding:20px;color:#ebedef"><div style="font-size:11px;color:#8b909a;text-transform:uppercase;letter-spacing:.08em">Telemetry</div><div style="margin-top:6px;font-size:16px;font-weight:600">Spotlight Surface</div><p style="margin:6px 0 0;font-size:13px;color:#9da3ae;line-height:1.5">Crisp obsidian depth with zero glow blur overflow.</p></div></div>`,
      code: `import React, { useRef } from "react";

export function SpotlightCard({ title, eyebrow, description, children }: { title: string; eyebrow?: string; description?: string; children?: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  return (
    <div
      ref={ref}
      onMouseMove={(e) => {
        const el = ref.current;
        if (!el) return;
        const r = el.getBoundingClientRect();
        el.style.setProperty("--mx", \`\${e.clientX - r.left}px\`);
        el.style.setProperty("--my", \`\${e.clientY - r.top}px\`);
      }}
      className="group relative overflow-hidden rounded-2xl border border-white/10 bg-[#131518] p-6"
    >
      <div className="pointer-events-none absolute -inset-px opacity-0 transition-opacity duration-300 group-hover:opacity-100" style={{ background: "radial-gradient(280px circle at var(--mx,50%) var(--my,0%), rgba(255,255,255,0.09), transparent 70%)" }} />
      <div className="relative z-10">
        {eyebrow && <div className="text-xs font-medium text-zinc-400">{eyebrow}</div>}
        <h3 className="mt-1 text-base font-medium text-zinc-100">{title}</h3>
        {description && <p className="mt-2 text-sm text-zinc-400">{description}</p>}
        {children}
      </div>
    </div>
  );
}`
    },
    {
      id: "reg_glass_command_bar",
      slug: "studio-command-palette",
      packId: "babel-studio-ui",
      title: "Studio Command Bar (Ctrl+K)",
      description: "Keyboard-first command palette with fuzzy filtering, section headers, and shortcut hints.",
      language: "tsx",
      framework: "react",
      tags: ["react", "tailwind", "command-palette", "modal", "keyboard", "saas"],
      requiredPlan: "plus",
      usageNotes: "Bind to Ctrl+K / Cmd+K globally. Accessible listbox navigation included.",
      dependencies: ["react", "lucide-react"],
      previewHtml: `<div style="font-family:system-ui;background:#0d0e11;padding:24px;min-height:140px;display:flex;align-items:center;justify-content:center"><div style="width:100%;max-width:340px;border-radius:14px;border:1px solid rgba(255,255,255,0.12);background:#1b1d20;overflow:hidden;box-shadow:0 20px 50px rgba(0,0,0,.55)"><div style="padding:12px 14px;border-bottom:1px solid rgba(255,255,255,0.08);color:#8b909a;font-size:13px">Search commands...</div><div style="padding:8px"><div style="padding:8px 10px;border-radius:8px;background:rgba(255,255,255,0.08);color:#fff;font-size:13px;display:flex;justify-content:space-between"><span>Deploy to Production</span><span style="color:#8b909a;font-size:11px">⌘↵</span></div><div style="padding:8px 10px;color:#a2a5aa;font-size:13px">Switch Theme</div></div></div></div>`,
      code: `import { useEffect, useState } from "react";

export interface CommandItem { id: string; label: string; shortcut?: string; onRun: () => void; }

export function StudioCommandBar({ items }: { items: CommandItem[] }) {
  const [open, setOpen] = useState(false);
  const [q, setQ] = useState("");
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") { e.preventDefault(); setOpen((v) => !v); }
      if (e.key === "Escape") setOpen(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, []);
  if (!open) return null;
  const filtered = items.filter((i) => i.label.toLowerCase().includes(q.toLowerCase()));
  return (
    <div className="fixed inset-0 z-50 flex items-start justify-center bg-black/60 pt-24" onClick={() => setOpen(false)}>
      <div className="w-full max-w-lg overflow-hidden rounded-2xl border border-white/10 bg-[#1B1D20] shadow-2xl" onClick={(e) => e.stopPropagation()}>
        <input autoFocus value={q} onChange={(e) => setQ(e.target.value)} placeholder="Type a command..." className="h-12 w-full border-b border-white/10 bg-transparent px-4 text-sm text-white focus:outline-none" />
        <div className="max-h-72 overflow-y-auto p-2">
          {filtered.map((item) => (
            <button key={item.id} onClick={() => { setOpen(false); item.onRun(); }} className="flex h-9 w-full items-center justify-between rounded-lg px-3 text-sm text-zinc-200 hover:bg-white/10">
              <span>{item.label}</span>
              {item.shortcut && <kbd className="text-xs text-zinc-400">{item.shortcut}</kbd>}
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}`
    },
    {
      id: "reg_bento_architecture",
      slug: "asymmetric-bento-showcase",
      packId: "babel-pro-kits",
      title: "Asymmetric Bento Hero Showcase",
      description: "Editorial 12-column bento section designed for developer tools and AI SaaS product pages.",
      language: "tsx",
      framework: "react",
      tags: ["react", "tailwind", "bento", "hero", "saas", "pro"],
      requiredPlan: "pro",
      usageNotes: "Pair with Geist Variable typography and subtle border-white/10 surfaces.",
      dependencies: ["react"],
      previewHtml: `<div style="font-family:system-ui;background:#0d0e11;padding:20px;min-height:140px;display:grid;grid-template-columns:7fr 5fr;gap:10px"><div style="border-radius:12px;border:1px solid rgba(255,255,255,0.1);background:#131518;padding:14px;color:#fff"><div style="font-size:13px;font-weight:600">Modular Core</div><div style="margin-top:4px;font-size:11px;color:#8b909a">Extend with plugins & remote nodes.</div></div><div style="border-radius:12px;border:1px solid rgba(255,255,255,0.1);background:#1b1d20;padding:14px;color:#fff"><div style="font-size:13px;font-weight:600">Cloud Sync</div><div style="margin-top:4px;font-size:11px;color:#8b909a">Instant FTS5 sync.</div></div></div>`,
      code: `export function BentoShowcase({ cards }: { cards: Array<{ title: string; subtitle: string; wide?: boolean }> }) {
  return (
    <div className="mx-auto grid max-w-6xl grid-cols-1 gap-4 md:grid-cols-12">
      {cards.map((c) => (
        <div key={c.title} className={\`rounded-2xl border border-white/10 bg-[#131518] p-6 \${c.wide ? "md:col-span-7" : "md:col-span-5"}\`}>
          <h3 className="text-lg font-medium text-white">{c.title}</h3>
          <p className="mt-2 text-sm text-zinc-400">{c.subtitle}</p>
        </div>
      ))}
    </div>
  );
}`
    }
  ];

  const stmt = db.prepare(`
    INSERT OR IGNORE INTO registry_items (
      id, slug, pack_id, title, description, kind, language, framework,
      tags_json, tags_text, code, preview_html, usage_notes, dependencies_json,
      required_plan, author_name, downloads, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, 'component', ?, ?, ?, ?, ?, ?, ?, ?, ?, 'Babel', 0, ?, ?)
  `);

  for (const s of seeds) {
    stmt.run(
      s.id,
      s.slug,
      s.packId,
      s.title,
      s.description,
      s.language,
      s.framework,
      JSON.stringify(s.tags),
      s.tags.join(" "),
      s.code,
      s.previewHtml,
      s.usageNotes,
      JSON.stringify(s.dependencies),
      s.requiredPlan,
      now,
      now
    );
  }
}

export function rowToAccount(row: Record<string, unknown>): CloudAccount {
  const plan = (String(row.plan || "free")) as BabelPlan;
  const ent = PLAN_ENTITLEMENTS[plan] ?? PLAN_ENTITLEMENTS.free;
  return {
    id: String(row.id),
    email: String(row.email),
    name: String(row.name),
    role: row.role === "admin" ? "admin" : "user",
    plan,
    relayNodeLimit: ent.relayNodeLimit,
    cloudSyncEnabled: ent.cloudSyncEnabled,
    cloudAutomationsEnabled: ent.cloudAutomationsEnabled,
    voiceEnabled: ent.voiceEnabled,
    createdAt: String(row.created_at)
  };
}

export function rowToRegistryItem(row: Record<string, unknown>, viewerPlan: BabelPlan): CloudRegistryItem {
  const requiredPlan = (String(row.required_plan || "free")) as BabelPlan;
  const viewerRank = PLAN_ENTITLEMENTS[viewerPlan]?.registryRank ?? 0;
  const reqRank = PLAN_ENTITLEMENTS[requiredPlan]?.registryRank ?? 0;
  const locked = viewerRank < reqRank;

  const parseArr = (raw: unknown): string[] => {
    try {
      return JSON.parse(String(raw || "[]")) as string[];
    } catch {
      return [];
    }
  };

  return {
    id: String(row.id),
    slug: String(row.slug),
    packId: String(row.pack_id),
    title: String(row.title),
    description: String(row.description),
    kind: (String(row.kind || "component")) as CloudRegistryItem["kind"],
    language: String(row.language || "tsx"),
    framework: String(row.framework || "react"),
    tags: parseArr(row.tags_json),
    code: locked ? null : String(row.code),
    previewHtml: row.preview_html ? String(row.preview_html) : null,
    usageNotes: String(row.usage_notes || ""),
    dependencies: parseArr(row.dependencies_json),
    requiredPlan,
    locked,
    authorName: String(row.author_name || "Babel"),
    downloads: Number(row.downloads || 0),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at)
  };
}
