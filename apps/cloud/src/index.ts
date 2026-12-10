import crypto from "node:crypto";
import http, { type IncomingMessage, type ServerResponse } from "node:http";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodePairingLink, type BabelPlan, type CloudAccount } from "@babel-harness/contracts";
import { WebSocketServer } from "ws";
import {
  hashPassword,
  hashToken,
  openCloudDatabase,
  PLAN_ENTITLEMENTS,
  rowToAccount,
  rowToRegistryItem,
  verifyPassword
} from "./db.js";
import { BabelRelayHub } from "./relay-hub.js";
import { CloudVoiceGateway } from "./voice-gateway.js";
import { renderCloudPortalHtml } from "./web-ui.js";

export interface CloudServerConfig {
  port: number;
  bindHost: string;
  publicUrl: string;
  sqlitePath: string;
  adminEmail?: string;
  adminPassword?: string;
  stripeSecretKey?: string;
  stripePricePlus?: string;
  stripePricePro?: string;
  geminiApiKey?: string;
}

async function readJson(req: IncomingMessage, maxBytes = 8 * 1024 * 1024): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const c of req) {
    const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
    total += buf.length;
    if (total > maxBytes) throw new Error("Request body too large.");
    chunks.push(buf);
  }
  const text = Buffer.concat(chunks).toString("utf8").trim();
  return text ? (JSON.parse(text) as Record<string, unknown>) : {};
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
  res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

function sanitizeFts(raw: string): string {
  const tokens = raw
    .replace(/["'*^():-]/g, " ")
    .split(/\s+/)
    .map((t) => t.trim())
    .filter((t) => t.length >= 2);
  return tokens.map((t) => `"${t}"*`).join(" OR ");
}

function generateShortPairCode(): string {
  const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
  const bytes = crypto.randomBytes(8);
  let raw = "";
  for (let i = 0; i < 8; i += 1) {
    raw += alphabet[bytes[i] % alphabet.length];
  }
  return `BBL-${raw.slice(0, 4)}-${raw.slice(4, 8)}`;
}

function normalizePairCode(input: string): string {
  const clean = input.toUpperCase().replace(/[^A-Z0-9]/g, "");
  if (clean.startsWith("BBL") && clean.length === 11) {
    return `BBL-${clean.slice(3, 7)}-${clean.slice(7, 11)}`;
  }
  if (clean.length === 8) {
    return `BBL-${clean.slice(0, 4)}-${clean.slice(4, 8)}`;
  }
  return input.trim().toUpperCase();
}

function renderLinuxNodeInstaller(publicUrl: string): string {
  return `#!/usr/bin/env sh
set -eu
CODE="\${1:-}"
APP_DIR="\$HOME/.babel-node/app"
BIN_DIR="\$HOME/.local/bin"
mkdir -p "\$HOME/.babel-node" "\$BIN_DIR"

if ! command -v node >/dev/null 2>&1; then
  echo "[babel-node] Node.js 22+ is required. Install Node.js first: https://nodejs.org"
  exit 1
fi

if ! command -v pnpm >/dev/null 2>&1; then
  corepack enable >/dev/null 2>&1 || npm install -g pnpm >/dev/null 2>&1 || true
fi

if [ -d "\$APP_DIR/.git" ]; then
  git -C "\$APP_DIR" pull --ff-only >/dev/null 2>&1 || true
else
  git clone --depth 1 https://github.com/5forzin/babel.git "\$APP_DIR"
fi

cd "\$APP_DIR"
pnpm install --frozen-lockfile --filter @babel-harness/node... >/dev/null 2>&1 || pnpm install --filter @babel-harness/node...
pnpm --filter @babel-harness/contracts run build
pnpm --filter @babel-harness/runtime-adapters run build
pnpm --filter @babel-harness/node run build

cat > "\$BIN_DIR/babel-node" <<EOF
#!/usr/bin/env sh
export BABEL_CLOUD_URL="${publicUrl}"
exec node "\$HOME/.babel-node/app/apps/node/dist/cli.js" "\\\$@"
EOF
chmod +x "\$BIN_DIR/babel-node"
export PATH="\$BIN_DIR:\$PATH"

if [ -n "\$CODE" ]; then
  exec "\$BIN_DIR/babel-node" connect "\$CODE"
else
  exec "\$BIN_DIR/babel-node"
fi
`;
}

function renderWindowsNodeInstaller(publicUrl: string): string {
  return `$ErrorActionPreference = "Stop"
$AppDir = Join-Path $env:USERPROFILE ".babel-node\\app"
$BinDir = Join-Path $env:USERPROFILE ".babel-node\\bin"
New-Item -ItemType Directory -Force -Path $BinDir | Out-Null

if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
  Write-Host "[babel-node] Node.js 22+ is required. Install from https://nodejs.org" -ForegroundColor Red
  exit 1
}

if (-not (Get-Command pnpm -ErrorAction SilentlyContinue)) {
  npm install -g pnpm | Out-Null
}

if (Test-Path (Join-Path $AppDir ".git")) {
  git -C $AppDir pull --ff-only | Out-Null
} else {
  git clone --depth 1 https://github.com/5forzin/babel.git $AppDir
}

Push-Location $AppDir
pnpm install --filter @babel-harness/node...
pnpm --filter @babel-harness/contracts run build
pnpm --filter @babel-harness/runtime-adapters run build
pnpm --filter @babel-harness/node run build
Pop-Location

$CmdPath = Join-Path $BinDir "babel-node.cmd"
@"
@echo off
set BABEL_CLOUD_URL=${publicUrl}
node "%USERPROFILE%\\.babel-node\\app\\apps\\node\\dist\\cli.js" %*
"@ | Set-Content -Path $CmdPath -Encoding ASCII

$UserPath = [Environment]::GetEnvironmentVariable("Path", "User")
if ($UserPath -notlike "*$BinDir*") {
  [Environment]::SetEnvironmentVariable("Path", "$UserPath;$BinDir", "User")
  $env:Path = "$env:Path;$BinDir"
}

Write-Host ""
Write-Host "babel-node installed! Starting interactive pairing..." -ForegroundColor Green
& $CmdPath
`;
}

export function createBabelCloudServer(overrides?: Partial<CloudServerConfig>) {
  const config: CloudServerConfig = {
    port: overrides?.port ?? Number(process.env.PORT || 8788),
    bindHost: overrides?.bindHost ?? (process.env.BIND_HOST || "127.0.0.1"),
    publicUrl: (overrides?.publicUrl ?? (process.env.BABEL_PUBLIC_URL || "https://babel.sforzin.dev")).replace(/\/+$/, ""),
    sqlitePath: overrides?.sqlitePath ?? (process.env.SQLITE_PATH || "/data/babel-cloud.sqlite"),
    adminEmail: overrides?.adminEmail ?? process.env.BABEL_ADMIN_EMAIL?.trim(),
    adminPassword: overrides?.adminPassword ?? process.env.BABEL_ADMIN_PASSWORD?.trim(),
    stripeSecretKey: overrides?.stripeSecretKey ?? process.env.STRIPE_SECRET_KEY?.trim(),
    stripePricePlus: overrides?.stripePricePlus ?? process.env.STRIPE_PRICE_PLUS?.trim(),
    stripePricePro: overrides?.stripePricePro ?? process.env.STRIPE_PRICE_PRO?.trim(),
    geminiApiKey: overrides?.geminiApiKey ?? process.env.GEMINI_API_KEY?.trim()
  };

  const db = openCloudDatabase(config.sqlitePath);
  const relayHub = new BabelRelayHub();
  const voiceGateway = new CloudVoiceGateway(config.geminiApiKey || "");

  // Optional deterministic admin bootstrap from env vars
  if (config.adminEmail && config.adminPassword) {
    const email = config.adminEmail.toLowerCase();
    const existing = db.prepare("SELECT id FROM users WHERE email = ?").get(email) as { id: string } | undefined;
    const now = new Date().toISOString();
    if (!existing) {
      db.prepare(`
        INSERT INTO users (id, email, name, password_hash, role, plan, created_at, updated_at)
        VALUES (?, ?, 'Anthony Sforzin', ?, 'admin', 'pro', ?, ?)
      `).run(`usr_${crypto.randomBytes(6).toString("hex")}`, email, hashPassword(config.adminPassword), now, now);
    }
  }

  const issueToken = (userId: string, label = "desktop"): string => {
    const raw = `bc_${crypto.randomBytes(28).toString("hex")}`;
    const now = new Date();
    const expires = new Date(now.getTime() + 90 * 24 * 60 * 60 * 1000).toISOString();
    db.prepare("INSERT INTO auth_tokens (token_hash, user_id, label, expires_at, created_at) VALUES (?, ?, ?, ?, ?)").run(
      hashToken(raw),
      userId,
      label,
      expires,
      now.toISOString()
    );
    return raw;
  };

  const authenticate = (req: IncomingMessage, url?: URL): CloudAccount | null => {
    const header = req.headers.authorization?.replace(/^Bearer\s+/i, "").trim();
    const queryTok = url?.searchParams.get("token")?.trim();
    const raw = header || queryTok || "";
    if (!raw) return null;
    const row = db
      .prepare(`
        SELECT u.* FROM auth_tokens t
        JOIN users u ON u.id = t.user_id
        WHERE t.token_hash = ? AND t.expires_at > ?
      `)
      .get(hashToken(raw), new Date().toISOString()) as Record<string, unknown> | undefined;
    return row ? rowToAccount(row) : null;
  };

  const server = http.createServer(async (req, res) => {
    const origin = req.headers.origin;
    if (origin) {
      res.setHeader("access-control-allow-origin", origin);
      res.setHeader("access-control-allow-methods", "GET, POST, PATCH, PUT, DELETE, OPTIONS");
      res.setHeader("access-control-allow-headers", "content-type, authorization");
    }
    if (req.method === "OPTIONS") {
      res.writeHead(204);
      res.end();
      return;
    }

    const url = new URL(req.url || "/", config.publicUrl);
    const pathname = url.pathname;

    try {
      if (pathname === "/health" && (req.method === "GET" || req.method === "HEAD")) {
        if (req.method === "HEAD") {
          res.writeHead(200, { "content-type": "application/json; charset=utf-8" });
          res.end();
          return;
        }
        return sendJson(res, 200, { ok: true, service: "babel-cloud", publicUrl: config.publicUrl });
      }

      if ((pathname === "/" || pathname === "/index.html") && (req.method === "GET" || req.method === "HEAD")) {
        res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
        res.end(req.method === "HEAD" ? undefined : renderCloudPortalHtml(config.publicUrl));
        return;
      }

      if (pathname === "/install-node.sh" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end(renderLinuxNodeInstaller(config.publicUrl));
        return;
      }

      if (pathname === "/install-node.ps1" && req.method === "GET") {
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8", "cache-control": "no-store" });
        res.end(renderWindowsNodeInstaller(config.publicUrl));
        return;
      }

      if (pathname === "/api/plans" && req.method === "GET") {
        return sendJson(res, 200, {
          plans: [
            { id: "free", ...PLAN_ENTITLEMENTS.free },
            { id: "plus", ...PLAN_ENTITLEMENTS.plus },
            { id: "pro", ...PLAN_ENTITLEMENTS.pro }
          ],
          stripeConfigured: Boolean(config.stripeSecretKey && config.stripePricePlus && config.stripePricePro)
        });
      }

      // Auth (supports both username e.g. "anthony.sforzin" and email)
      if (pathname === "/api/auth/register" && req.method === "POST") {
        const body = await readJson(req);
        const email = String(body.username || body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const name = String(body.name || email.split("@")[0] || "Developer").trim();
        if (email.length < 3 || /\s/.test(email) || password.length < 8) {
          return sendJson(res, 400, { error: "Valid username/email (min 3 chars, no spaces) and password (min 8 characters) are required." });
        }
        const exists = db.prepare("SELECT id FROM users WHERE email = ?").get(email);
        if (exists) return sendJson(res, 409, { error: "Account already exists for this username or email." });

        const userCountRow = db.prepare("SELECT COUNT(*) as c FROM users").get() as { c: number };
        const isFirstUser = (userCountRow?.c ?? 0) === 0;
        const id = `usr_${crypto.randomBytes(6).toString("hex")}`;
        const now = new Date().toISOString();

        db.prepare(`
          INSERT INTO users (id, email, name, password_hash, role, plan, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        `).run(id, email, name, hashPassword(password), isFirstUser ? "admin" : "user", isFirstUser ? "pro" : "free", now, now);

        const row = db.prepare("SELECT * FROM users WHERE id = ?").get(id) as Record<string, unknown>;
        return sendJson(res, 201, { token: issueToken(id), account: rowToAccount(row) });
      }

      if (pathname === "/api/auth/login" && req.method === "POST") {
        const body = await readJson(req);
        const email = String(body.username || body.email || "").trim().toLowerCase();
        const password = String(body.password || "");
        const row = db.prepare("SELECT * FROM users WHERE email = ?").get(email) as Record<string, unknown> | undefined;
        if (!row || !verifyPassword(password, String(row.password_hash || ""))) {
          return sendJson(res, 401, { error: "Invalid username/email or password." });
        }
        return sendJson(res, 200, { token: issueToken(String(row.id)), account: rowToAccount(row) });
      }

      if (pathname === "/api/auth/me" && req.method === "GET") {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Not authenticated." });
        return sendJson(res, 200, { account });
      }

      if (pathname === "/api/auth/redeem" && req.method === "POST") {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Sign in first to redeem an invite code." });
        const body = await readJson(req);
        const code = String(body.code || "").trim().toUpperCase();
        const inv = db.prepare("SELECT * FROM invite_codes WHERE code = ?").get(code) as
          | { code: string; plan: BabelPlan; max_uses: number; used_count: number }
          | undefined;
        if (!inv || inv.used_count >= inv.max_uses) {
          return sendJson(res, 404, { error: "Invite code is invalid or fully redeemed." });
        }
        const now = new Date().toISOString();
        db.prepare("UPDATE invite_codes SET used_count = used_count + 1 WHERE code = ?").run(code);
        db.prepare("UPDATE users SET plan = ?, updated_at = ? WHERE id = ?").run(inv.plan, now, account.id);
        const row = db.prepare("SELECT * FROM users WHERE id = ?").get(account.id) as Record<string, unknown>;
        return sendJson(res, 200, { account: rowToAccount(row) });
      }

      // Billing Checkout (Stripe Checkout ready when env vars configured)
      if (pathname === "/api/billing/checkout" && req.method === "POST") {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Sign in first to upgrade." });
        const body = await readJson(req);
        const plan = body.plan === "pro" ? "pro" : "plus";
        const priceId = plan === "pro" ? config.stripePricePro : config.stripePricePlus;

        if (!config.stripeSecretKey || !priceId) {
          return sendJson(res, 200, {
            checkoutUrl: null,
            message: `Stripe checkout is not yet configured on this server. Redeem an invite code or ask the admin to grant ${plan.toUpperCase()}.`
          });
        }

        const params = new URLSearchParams({
          mode: "subscription",
          success_url: `${config.publicUrl}/?upgraded=${plan}`,
          cancel_url: `${config.publicUrl}/?canceled=1`,
          customer_email: account.email,
          "line_items[0][price]": priceId,
          "line_items[0][quantity]": "1",
          "metadata[babelUserId]": account.id,
          "metadata[babelPlan]": plan
        });
        const stripeRes = await fetch("https://api.stripe.com/v1/checkout/sessions", {
          method: "POST",
          headers: {
            authorization: `Bearer ${config.stripeSecretKey}`,
            "content-type": "application/x-www-form-urlencoded"
          },
          body: params.toString()
        });
        const stripeData = (await stripeRes.json()) as { url?: string; error?: { message?: string } };
        if (!stripeRes.ok || !stripeData.url) {
          return sendJson(res, 502, { error: stripeData.error?.message || "Failed to initialize Stripe checkout." });
        }
        return sendJson(res, 200, { checkoutUrl: stripeData.url });
      }

      // Cloud Component Registry (FTS5 search + Plan gating + Publish)
      if (pathname === "/api/registry" && req.method === "GET") {
        const account = authenticate(req, url);
        const viewerPlan: BabelPlan = account?.plan ?? "free";
        const q = url.searchParams.get("q")?.trim() || "";
        const fts = sanitizeFts(q);

        const rows = (
          fts
            ? db
                .prepare(`
                  SELECT ri.* FROM registry_fts f
                  JOIN registry_items ri ON ri.rowid = f.rowid
                  WHERE registry_fts MATCH ?
                  ORDER BY bm25(registry_fts, 10.0, 5.0, 6.0, 4.0, 2.0)
                  LIMIT 60
                `)
                .all(fts)
            : db.prepare("SELECT * FROM registry_items ORDER BY downloads DESC, updated_at DESC LIMIT 80").all()
        ) as Array<Record<string, unknown>>;

        return sendJson(res, 200, {
          items: rows.map((r) => rowToRegistryItem(r, viewerPlan)),
          viewerPlan
        });
      }

      if (pathname === "/api/registry" && req.method === "POST") {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Sign in to publish components." });
        const body = await readJson(req);
        const title = String(body.title || "").trim();
        const code = String(body.code || "");
        if (!title || !code) return sendJson(res, 400, { error: "title and code are required." });

        const requiredPlan: BabelPlan =
          account.role === "admin" && (body.requiredPlan === "plus" || body.requiredPlan === "pro")
            ? body.requiredPlan
            : "free";
        const id = `reg_${crypto.randomBytes(6).toString("hex")}`;
        const slugBase = title
          .toLowerCase()
          .replace(/[^a-z0-9]+/g, "-")
          .replace(/^-|-$/g, "")
          .slice(0, 48);
        const slug = `${slugBase || "component"}-${crypto.randomBytes(3).toString("hex")}`;
        const tags = Array.isArray(body.tags) ? body.tags.filter((t): t is string => typeof t === "string") : [];
        const deps = Array.isArray(body.dependencies)
          ? body.dependencies.filter((d): d is string => typeof d === "string")
          : [];
        const now = new Date().toISOString();

        db.prepare(`
          INSERT INTO registry_items (
            id, slug, pack_id, title, description, kind, language, framework,
            tags_json, tags_text, code, preview_html, usage_notes, dependencies_json,
            required_plan, author_id, author_name, downloads, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?)
        `).run(
          id,
          slug,
          typeof body.packId === "string" && body.packId.trim() ? body.packId.trim() : "community",
          title,
          String(body.description || "").trim(),
          typeof body.kind === "string" ? body.kind : "component",
          typeof body.language === "string" ? body.language : "tsx",
          typeof body.framework === "string" ? body.framework : "react",
          JSON.stringify(tags),
          tags.join(" "),
          code,
          typeof body.previewHtml === "string" ? body.previewHtml : null,
          String(body.usageNotes || "").trim(),
          JSON.stringify(deps),
          requiredPlan,
          account.id,
          account.name,
          now,
          now
        );

        const row = db.prepare("SELECT * FROM registry_items WHERE id = ?").get(id) as Record<string, unknown>;
        return sendJson(res, 201, { item: rowToRegistryItem(row, account.plan) });
      }

      const dlMatch = pathname.match(/^\/api\/registry\/([^/]+)\/download$/);
      if (dlMatch && req.method === "POST") {
        const account = authenticate(req, url);
        const viewerPlan: BabelPlan = account?.plan ?? "free";
        const id = decodeURIComponent(dlMatch[1]);
        const row = db.prepare("SELECT * FROM registry_items WHERE id = ? OR slug = ?").get(id, id) as
          | Record<string, unknown>
          | undefined;
        if (!row) return sendJson(res, 404, { error: "Component not found." });
        const item = rowToRegistryItem(row, viewerPlan);
        if (item.locked) {
          return sendJson(res, 403, { error: `This component requires Babel ${item.requiredPlan.toUpperCase()}.` });
        }
        db.prepare("UPDATE registry_items SET downloads = downloads + 1 WHERE id = ?").run(item.id);
        return sendJson(res, 200, { item: { ...item, downloads: item.downloads + 1 } });
      }

      // Cloud Sync (Plus & Pro)
      const syncMatch = pathname.match(/^\/api\/sync\/(library|playbooks)$/);
      if (syncMatch && (req.method === "GET" || req.method === "PUT")) {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Sign in to use Babel Cloud Sync." });
        if (!account.cloudSyncEnabled) {
          return sendJson(res, 403, { error: "Cloud Sync requires Babel Plus or Pro." });
        }
        const ns = syncMatch[1];
        if (req.method === "GET") {
          const row = db
            .prepare("SELECT payload_json, revision, updated_at FROM sync_snapshots WHERE user_id = ? AND namespace = ?")
            .get(account.id, ns) as { payload_json: string; revision: number; updated_at: string } | undefined;
          return sendJson(res, 200, {
            namespace: ns,
            revision: row?.revision ?? 0,
            updatedAt: row?.updated_at ?? null,
            items: row ? (JSON.parse(row.payload_json) as unknown[]) : []
          });
        }
        const body = await readJson(req);
        const items = Array.isArray(body.items) ? body.items : [];
        const now = new Date().toISOString();
        const existing = db
          .prepare("SELECT revision FROM sync_snapshots WHERE user_id = ? AND namespace = ?")
          .get(account.id, ns) as { revision: number } | undefined;
        const nextRev = (existing?.revision ?? 0) + 1;
        db.prepare(`
          INSERT INTO sync_snapshots (user_id, namespace, payload_json, revision, updated_at)
          VALUES (?, ?, ?, ?, ?)
          ON CONFLICT(user_id, namespace) DO UPDATE SET
            payload_json = excluded.payload_json,
            revision = excluded.revision,
            updated_at = excluded.updated_at
        `).run(account.id, ns, JSON.stringify(items), nextRev, now);
        return sendJson(res, 200, { namespace: ns, revision: nextRev, updatedAt: now, count: items.length });
      }

      // Managed Babel Relay Nodes (Plus: 5, Pro: unlimited)
      if (pathname === "/api/relay/nodes" && req.method === "GET") {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Unauthorized." });
        const rows = db.prepare("SELECT id, name, default_workspace, last_seen_at, created_at FROM relay_nodes WHERE user_id = ?").all(account.id) as Array<Record<string, unknown>>;
        return sendJson(res, 200, {
          nodes: rows.map((r) => ({
            id: String(r.id),
            name: String(r.name),
            defaultWorkspace: r.default_workspace ? String(r.default_workspace) : null,
            online: relayHub.isNodeOnline(String(r.id)),
            lastSeenAt: r.last_seen_at ? String(r.last_seen_at) : null,
            createdAt: String(r.created_at)
          })),
          limit: account.relayNodeLimit
        });
      }

      if (pathname === "/api/relay/nodes" && req.method === "POST") {
        const account = authenticate(req, url);
        if (!account) return sendJson(res, 401, { error: "Sign in to register a Babel Relay node." });
        if (account.relayNodeLimit <= 0) {
          return sendJson(res, 403, { error: "Managed Babel Relay requires Babel Plus or Pro." });
        }
        const countRow = db.prepare("SELECT COUNT(*) as c FROM relay_nodes WHERE user_id = ?").get(account.id) as { c: number };
        if ((countRow?.c ?? 0) >= account.relayNodeLimit) {
          return sendJson(res, 403, { error: `Relay limit reached (${account.relayNodeLimit} nodes). Upgrade to Babel Pro for unlimited nodes.` });
        }

        const body = await readJson(req);
        const name = String(body.name || "Remote Machine").trim();
        const nodeId = `rn_${crypto.randomBytes(6).toString("hex")}`;
        const nodeToken = `bnr_${crypto.randomBytes(24).toString("hex")}`;
        const shortCode = generateShortPairCode();
        const now = new Date();
        const nowIso = now.toISOString();
        const expiresAt = new Date(now.getTime() + 30 * 60 * 1000).toISOString();
        const defaultWorkspace = typeof body.defaultWorkspace === "string" && body.defaultWorkspace.trim()
          ? body.defaultWorkspace.trim()
          : null;

        db.prepare(`
          INSERT INTO relay_nodes (id, user_id, name, node_token_hash, default_workspace, created_at)
          VALUES (?, ?, ?, ?, ?, ?)
        `).run(nodeId, account.id, name, hashToken(nodeToken), defaultWorkspace, nowIso);

        db.prepare(`
          INSERT INTO relay_pair_codes (code, user_id, node_id, node_token, default_workspace, expires_at, created_at)
          VALUES (?, ?, ?, ?, ?, ?, ?)
        `).run(shortCode, account.id, nodeId, nodeToken, defaultWorkspace, expiresAt, nowIso);

        const relayWsUrl = `${config.publicUrl.replace(/^http/, "ws")}/ws/relay`;
        const pairingLink = encodePairingLink({
          name,
          nodeId,
          endpoint: relayWsUrl,
          transport: "relay",
          authToken: nodeToken,
          defaultWorkspace: defaultWorkspace ?? undefined
        });

        return sendJson(res, 201, {
          nodeId,
          name,
          relayUrl: relayWsUrl,
          nodeToken,
          shortCode,
          expiresAt,
          pairingLink,
          installLinux: `curl -fsSL ${config.publicUrl}/install-node.sh | sh -s -- ${shortCode}`,
          installWindows: `irm ${config.publicUrl}/install-node.ps1 | iex`,
          nodeCommand: `babel-node connect ${shortCode}`
        });
      }

      // Claim a short pairing code from `babel-node` CLI (Linux/Windows)
      if (pathname === "/api/relay/claim" && req.method === "POST") {
        const body = await readJson(req);
        const code = normalizePairCode(String(body.code || ""));
        if (!code) return sendJson(res, 400, { error: "Pairing code is required." });

        const row = db
          .prepare(`
            SELECT pc.*, rn.name AS node_name
            FROM relay_pair_codes pc
            JOIN relay_nodes rn ON rn.id = pc.node_id
            WHERE pc.code = ?
          `)
          .get(code) as
          | {
              code: string;
              user_id: string;
              node_id: string;
              node_token: string;
              node_name: string;
              default_workspace: string | null;
              expires_at: string;
              claimed_at: string | null;
            }
          | undefined;

        if (!row) return sendJson(res, 404, { error: "Invalid pairing code. Generate a new code in Babel Desktop -> Nodes." });
        if (row.claimed_at) return sendJson(res, 409, { error: "This pairing code has already been used." });
        if (new Date(row.expires_at).getTime() < Date.now()) {
          return sendJson(res, 410, { error: "This pairing code expired. Generate a fresh one in Babel Desktop." });
        }

        const nowIso = new Date().toISOString();
        const hostname = typeof body.hostname === "string" && body.hostname.trim() ? body.hostname.trim() : null;
        const workspace = typeof body.workspace === "string" && body.workspace.trim() ? body.workspace.trim() : row.default_workspace;
        const resolvedName =
          row.node_name === "Remote Machine" && hostname ? hostname : row.node_name;

        db.prepare("UPDATE relay_pair_codes SET claimed_at = ? WHERE code = ?").run(nowIso, code);
        db.prepare("UPDATE relay_nodes SET name = ?, default_workspace = COALESCE(default_workspace, ?), last_seen_at = ? WHERE id = ?").run(
          resolvedName,
          workspace,
          nowIso,
          row.node_id
        );

        const relayWsUrl = `${config.publicUrl.replace(/^http/, "ws")}/ws/relay`;
        return sendJson(res, 200, {
          nodeId: row.node_id,
          name: resolvedName,
          relayUrl: relayWsUrl,
          nodeToken: row.node_token,
          defaultWorkspace: workspace
        });
      }

      // Managed Voice Dictation (included in Babel Plus & Pro — zero API keys on client)
      if (pathname === "/api/voice/transcribe" && req.method === "POST") {
        const account = authenticate(req, url);
        if (!account) {
          return sendJson(res, 401, { error: "Sign in to Babel Cloud to use Voice Dictation." });
        }
        if (!account.voiceEnabled) {
          return sendJson(res, 403, {
            error: "Voice Dictation & Live Voice are included with Babel Plus and Pro plans."
          });
        }
        const body = await readJson(req, 24 * 1024 * 1024);
        const audioBase64 = typeof body.audioBase64 === "string" ? body.audioBase64 : "";
        if (!audioBase64) return sendJson(res, 400, { error: "audioBase64 is required." });
        const result = await voiceGateway.transcribeAudio({
          audioBase64,
          mimeType: typeof body.mimeType === "string" ? body.mimeType : "audio/webm",
          model: typeof body.model === "string" ? body.model : undefined,
          clean: typeof body.clean === "boolean" ? body.clean : undefined
        });
        return sendJson(res, 200, result);
      }

      // Admin endpoints
      if (pathname === "/api/admin/users" && req.method === "GET") {
        const account = authenticate(req, url);
        if (!account || account.role !== "admin") return sendJson(res, 403, { error: "Admin required." });
        const rows = db.prepare("SELECT * FROM users ORDER BY created_at DESC").all() as Array<Record<string, unknown>>;
        return sendJson(res, 200, { users: rows.map(rowToAccount) });
      }

      const adminUserMatch = pathname.match(/^\/api\/admin\/users\/([^/]+)$/);
      if (adminUserMatch && req.method === "PATCH") {
        const account = authenticate(req, url);
        if (!account || account.role !== "admin") return sendJson(res, 403, { error: "Admin required." });
        const body = await readJson(req);
        const plan = body.plan === "plus" || body.plan === "pro" ? body.plan : "free";
        db.prepare("UPDATE users SET plan = ?, updated_at = ? WHERE id = ?").run(
          plan,
          new Date().toISOString(),
          decodeURIComponent(adminUserMatch[1])
        );
        return sendJson(res, 200, { ok: true, plan });
      }

      if (pathname === "/api/admin/invites" && req.method === "POST") {
        const account = authenticate(req, url);
        if (!account || account.role !== "admin") return sendJson(res, 403, { error: "Admin required." });
        const body = await readJson(req);
        const plan: BabelPlan = body.plan === "plus" ? "plus" : "pro";
        const maxUses = Math.max(1, Math.min(500, Number(body.maxUses ?? 1)));
        const code = `BABEL-${plan.toUpperCase()}-${crypto.randomBytes(4).toString("hex").toUpperCase()}`;
        db.prepare("INSERT INTO invite_codes (code, plan, max_uses, used_count, created_by, created_at) VALUES (?, ?, ?, 0, ?, ?)").run(
          code,
          plan,
          maxUses,
          account.id,
          new Date().toISOString()
        );
        return sendJson(res, 201, { code, plan, maxUses });
      }

      sendJson(res, 404, { error: `Route not found: ${req.method} ${pathname}` });
    } catch (err) {
      sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
    }
  });

  // WebSocket Upgrade Handler (/ws/relay and /ws/voice-live)
  const wss = new WebSocketServer({ noServer: true });
  server.on("upgrade", (req, socket, head) => {
    const url = new URL(req.url || "/", config.publicUrl);

    if (url.pathname === "/ws/voice-live") {
      const account = authenticate(req, url);
      if (!account) {
        socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
        socket.destroy();
        return;
      }

      const voice = url.searchParams.get("voice") || undefined;
      const model = url.searchParams.get("model") || undefined;
      const ctxHeader = req.headers["x-babel-voice-context"];
      let contextSummary: string | undefined;
      if (typeof ctxHeader === "string" && ctxHeader.trim()) {
        try {
          contextSummary = Buffer.from(ctxHeader.trim(), "base64").toString("utf8").slice(0, 2000);
        } catch {
          /* ignore malformed context */
        }
      }

      wss.handleUpgrade(req, socket, head, (ws) => {
        if (!account.voiceEnabled) {
          ws.send(
            JSON.stringify({
              type: "error",
              code: "PLAN_REQUIRED",
              message: "Live Voice is included with Babel Plus and Pro plans."
            })
          );
          ws.close(1008, "Babel Plus or Pro required");
          return;
        }
        voiceGateway.attachLiveSession(ws, { voice, model, contextSummary });
      });
      return;
    }

    if (url.pathname !== "/ws/relay") {
      socket.destroy();
      return;
    }

    const role = url.searchParams.get("role") || "client";
    const nodeId = url.searchParams.get("nodeId") || "";
    const rawToken = req.headers.authorization?.replace(/^Bearer\s+/i, "").trim() || url.searchParams.get("token") || "";

    if (!nodeId || !rawToken) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    const nodeRow = db.prepare("SELECT id, user_id, node_token_hash FROM relay_nodes WHERE id = ?").get(nodeId) as
      | { id: string; user_id: string; node_token_hash: string }
      | undefined;

    if (!nodeRow) {
      socket.write("HTTP/1.1 404 Not Found\r\n\r\n");
      socket.destroy();
      return;
    }

    const tokenMatchesNode = hashToken(rawToken) === nodeRow.node_token_hash;
    const authedUser = authenticate(req, url);
    const tokenMatchesOwner = Boolean(authedUser && authedUser.id === nodeRow.user_id && authedUser.relayNodeLimit > 0);

    if (role === "node" && !tokenMatchesNode) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }
    if (role !== "node" && !tokenMatchesNode && !tokenMatchesOwner) {
      socket.write("HTTP/1.1 401 Unauthorized\r\n\r\n");
      socket.destroy();
      return;
    }

    wss.handleUpgrade(req, socket, head, (ws) => {
      if (role === "node") {
        relayHub.attachNode(nodeRow.id, nodeRow.user_id, ws, () => {
          db.prepare("UPDATE relay_nodes SET last_seen_at = ? WHERE id = ?").run(new Date().toISOString(), nodeRow.id);
        });
      } else {
        relayHub.attachClient(nodeRow.id, nodeRow.user_id, ws);
      }
    });
  });

  return {
    config,
    db,
    server,
    relayHub,
    listen(): Promise<number> {
      return new Promise((resolve) => {
        server.listen(config.port, config.bindHost, () => {
          const addr = server.address();
          resolve(typeof addr === "object" && addr ? addr.port : config.port);
        });
      });
    },
    async close(): Promise<void> {
      voiceGateway.closeAll();
      relayHub.closeAll();
      for (const c of wss.clients) c.terminate();
      wss.close();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
        server.closeAllConnections?.();
      });
      db.close();
    }
  };
}

const isEntrypoint =
  process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));

if (isEntrypoint) {
  const cloud = createBabelCloudServer();
  cloud.listen().then((port) => {
    console.log(`[babel-cloud] listening on http://${cloud.config.bindHost}:${port} (public: ${cloud.config.publicUrl})`);
  });
}
