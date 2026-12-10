import type { DatabaseSync } from "node:sqlite";
import type { BabelPlan, CloudAccount, CloudRegistryItem, LibraryItem, PlaybookRule } from "@babel-harness/contracts";
import type { LocalSecretVault } from "./crypto-vault.js";
import type { LearningService } from "./learning-service.js";
import type { LibraryService } from "./library-service.js";
import type { NodeHubService } from "./node-hub.js";

export interface CloudStatus {
  hubUrl: string;
  signedIn: boolean;
  account: CloudAccount | null;
  lastSyncedAt: string | null;
}

interface CloudRow {
  hub_url: string;
  token_enc: string;
  account_json: string | null;
  last_synced_at: string | null;
}

export class CloudClientService {
  constructor(
    private readonly db: DatabaseSync,
    private readonly vault: LocalSecretVault,
    private readonly library: LibraryService,
    private readonly learning: LearningService,
    private readonly nodeHub: NodeHubService
  ) {}

  private getRow(): CloudRow {
    const row = this.db.prepare("SELECT * FROM cloud_session WHERE id = 1").get() as unknown as CloudRow | undefined;
    return (
      row ?? {
        hub_url: "https://babel.sforzin.dev",
        token_enc: "",
        account_json: null,
        last_synced_at: null
      }
    );
  }

  private getToken(): string {
    return this.vault.decrypt(this.getRow().token_enc);
  }

  getStatus(): CloudStatus {
    const row = this.getRow();
    const token = this.vault.decrypt(row.token_enc);
    let account: CloudAccount | null = null;
    if (row.account_json) {
      try {
        account = JSON.parse(row.account_json) as CloudAccount;
      } catch {
        account = null;
      }
    }
    return {
      hubUrl: row.hub_url || "https://babel.sforzin.dev",
      signedIn: Boolean(token && account),
      account,
      lastSyncedAt: row.last_synced_at
    };
  }

  getAuthContext(): { hubUrl: string; token: string; status: CloudStatus } {
    const status = this.getStatus();
    return {
      hubUrl: status.hubUrl,
      token: this.getToken(),
      status
    };
  }

  setHubUrl(hubUrl: string): CloudStatus {
    const clean = hubUrl.trim().replace(/\/+$/, "") || "https://babel.sforzin.dev";
    this.db
      .prepare("UPDATE cloud_session SET hub_url = ?, updated_at = ? WHERE id = 1")
      .run(clean, new Date().toISOString());
    return this.getStatus();
  }

  private saveSession(token: string, account: CloudAccount): CloudStatus {
    this.db
      .prepare("UPDATE cloud_session SET token_enc = ?, account_json = ?, updated_at = ? WHERE id = 1")
      .run(this.vault.encrypt(token), JSON.stringify(account), new Date().toISOString());
    return this.getStatus();
  }

  logout(): CloudStatus {
    this.db
      .prepare("UPDATE cloud_session SET token_enc = '', account_json = NULL, updated_at = ? WHERE id = 1")
      .run(new Date().toISOString());
    return this.getStatus();
  }

  private async request<T>(pathname: string, init?: RequestInit): Promise<T> {
    const { hubUrl } = this.getStatus();
    const token = this.getToken();
    const headers: Record<string, string> = {
      "content-type": "application/json",
      ...(token ? { authorization: `Bearer ${token}` } : {}),
      ...(init?.headers as Record<string, string> | undefined)
    };
    const res = await fetch(`${hubUrl}${pathname}`, {
      ...init,
      headers,
      signal: AbortSignal.timeout(12_000)
    });
    const data = (await res.json().catch(() => ({}))) as T & { error?: string };
    if (!res.ok) {
      throw new Error(data.error || `Babel Cloud HTTP ${res.status}`);
    }
    return data;
  }

  async register(email: string, password: string, name: string): Promise<CloudStatus> {
    const data = await this.request<{ token: string; account: CloudAccount }>("/api/auth/register", {
      method: "POST",
      body: JSON.stringify({ email, password, name })
    });
    return this.saveSession(data.token, data.account);
  }

  async login(email: string, password: string): Promise<CloudStatus> {
    const data = await this.request<{ token: string; account: CloudAccount }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password })
    });
    return this.saveSession(data.token, data.account);
  }

  async refreshAccount(): Promise<CloudStatus> {
    if (!this.getToken()) return this.getStatus();
    try {
      const data = await this.request<{ account: CloudAccount }>("/api/auth/me");
      this.db
        .prepare("UPDATE cloud_session SET account_json = ?, updated_at = ? WHERE id = 1")
        .run(JSON.stringify(data.account), new Date().toISOString());
    } catch {
      // keep cached account if temporarily offline
    }
    return this.getStatus();
  }

  async redeemInvite(code: string): Promise<CloudStatus> {
    const data = await this.request<{ account: CloudAccount }>("/api/auth/redeem", {
      method: "POST",
      body: JSON.stringify({ code })
    });
    this.db
      .prepare("UPDATE cloud_session SET account_json = ?, updated_at = ? WHERE id = 1")
      .run(JSON.stringify(data.account), new Date().toISOString());
    return this.getStatus();
  }

  async createCheckout(plan: "plus" | "pro"): Promise<{ checkoutUrl: string | null; message?: string }> {
    return this.request<{ checkoutUrl: string | null; message?: string }>("/api/billing/checkout", {
      method: "POST",
      body: JSON.stringify({ plan })
    });
  }

  async searchRegistry(query = ""): Promise<{ items: CloudRegistryItem[]; viewerPlan: BabelPlan }> {
    return this.request<{ items: CloudRegistryItem[]; viewerPlan: BabelPlan }>(
      `/api/registry${query ? `?q=${encodeURIComponent(query)}` : ""}`
    );
  }

  async installRegistryItem(registryId: string): Promise<LibraryItem> {
    const { item } = await this.request<{ item: CloudRegistryItem }>(
      `/api/registry/${encodeURIComponent(registryId)}/download`,
      { method: "POST", body: "{}" }
    );
    if (!item.code) {
      throw new Error(`Component "${item.title}" requires Babel ${item.requiredPlan.toUpperCase()}.`);
    }
    return this.library.upsert({
      id: `cloud_${item.id}`,
      packId: `cloud:${item.packId}`,
      title: item.title,
      description: item.description,
      kind: item.kind,
      language: item.language,
      framework: item.framework,
      tags: item.tags,
      code: item.code,
      usageNotes: item.usageNotes,
      dependencies: item.dependencies,
      sourceRef: `${this.getStatus().hubUrl}/#component=${item.slug}`
    });
  }

  async publishLocalItem(libraryItemId: string, requiredPlan: BabelPlan = "free"): Promise<CloudRegistryItem> {
    const local = this.library.getById(libraryItemId);
    if (!local) throw new Error("Local library item not found.");
    const { item } = await this.request<{ item: CloudRegistryItem }>("/api/registry", {
      method: "POST",
      body: JSON.stringify({
        packId: local.packId,
        title: local.title,
        description: local.description,
        kind: local.kind,
        language: local.language,
        framework: local.framework,
        tags: local.tags,
        code: local.code,
        usageNotes: local.usageNotes,
        dependencies: local.dependencies,
        requiredPlan
      })
    });
    return item;
  }

  async syncNow(): Promise<{ pushedLibrary: number; pushedPlaybooks: number; pulledLibrary: number; pulledPlaybooks: number; syncedAt: string }> {
    const localLib = this.library.list();
    const localPlaybooks = this.learning.listPlaybooks();

    const remoteLib = await this.request<{ items: LibraryItem[] }>("/api/sync/library");
    const remotePb = await this.request<{ items: PlaybookRule[] }>("/api/sync/playbooks");

    let pulledLibrary = 0;
    const localLibIds = new Set(localLib.map((i) => i.id));
    for (const item of remoteLib.items ?? []) {
      if (item.id && item.title && item.code && !localLibIds.has(item.id)) {
        this.library.upsert(item);
        pulledLibrary += 1;
      }
    }

    let pulledPlaybooks = 0;
    const localPbIds = new Set(localPlaybooks.map((p) => p.id));
    for (const pb of remotePb.items ?? []) {
      if (pb.id && pb.title && pb.rule && !localPbIds.has(pb.id)) {
        this.learning.upsertPlaybook(pb);
        pulledPlaybooks += 1;
      }
    }

    const mergedLib = this.library.list();
    const mergedPb = this.learning.listPlaybooks();
    await this.request("/api/sync/library", { method: "PUT", body: JSON.stringify({ items: mergedLib }) });
    await this.request("/api/sync/playbooks", { method: "PUT", body: JSON.stringify({ items: mergedPb }) });

    const syncedAt = new Date().toISOString();
    this.db.prepare("UPDATE cloud_session SET last_synced_at = ?, updated_at = ? WHERE id = 1").run(syncedAt, syncedAt);

    return {
      pushedLibrary: mergedLib.length,
      pushedPlaybooks: mergedPb.length,
      pulledLibrary,
      pulledPlaybooks,
      syncedAt
    };
  }

  async createManagedRelayNode(name: string, defaultWorkspace?: string): Promise<{
    nodeId: string;
    shortCode: string;
    expiresAt: string;
    installLinux: string;
    installWindows: string;
    pairingLink: string;
    nodeCommand: string;
  }> {
    const res = await this.request<{
      nodeId: string;
      name: string;
      relayUrl: string;
      nodeToken: string;
      shortCode: string;
      expiresAt: string;
      installLinux: string;
      installWindows: string;
      pairingLink: string;
      nodeCommand: string;
    }>("/api/relay/nodes", {
      method: "POST",
      body: JSON.stringify({ name, defaultWorkspace })
    });

    this.nodeHub.registerNode({
      id: res.nodeId,
      name: res.name,
      endpoint: res.relayUrl,
      transport: "relay",
      authToken: res.nodeToken,
      defaultWorkspace: defaultWorkspace ?? null
    });

    return {
      nodeId: res.nodeId,
      shortCode: res.shortCode,
      expiresAt: res.expiresAt,
      installLinux: res.installLinux,
      installWindows: res.installWindows,
      pairingLink: res.pairingLink,
      nodeCommand: res.nodeCommand
    };
  }
}
