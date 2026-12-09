#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import readline from "node:readline";
import { encodePairingLink } from "@babel-harness/contracts";
import { connectBabelNodeToRelay, createBabelNodeServer, detectPreferredHost, type BabelNodeConfig } from "./server.js";

const CONFIG_DIR = path.join(os.homedir(), ".babel-node");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");
const DEFAULT_CLOUD_URL = (process.env.BABEL_CLOUD_URL || "https://babel.sforzin.dev").replace(/\/+$/, "");

function loadOrCreateConfig(): BabelNodeConfig {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (fs.existsSync(CONFIG_PATH)) {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as BabelNodeConfig;
  }
  const initial: BabelNodeConfig = {
    name: os.hostname(),
    bindHost: "0.0.0.0",
    port: 8790,
    authToken: `bn_${crypto.randomBytes(24).toString("hex")}`,
    allowedWorkspaces: [process.cwd()],
    cloudUrl: DEFAULT_CLOUD_URL
  };
  saveConfig(initial);
  return initial;
}

function saveConfig(cfg: BabelNodeConfig): void {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(cfg, null, 2), { encoding: "utf8", mode: 0o600 });
}

function getFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

function ask(question: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  return new Promise((resolve) => {
    rl.question(question, (ans) => {
      rl.close();
      resolve(ans.trim());
    });
  });
}

function printBanner(cloudUrl: string): void {
  console.log("");
  console.log("    /\\      BABEL NODE");
  console.log("   /  \\     Remote Agent Harness (Linux & Windows)");
  console.log(`  /____\\    Cloud: ${cloudUrl}`);
  console.log("");
}

function printPairingInfo(cfg: BabelNodeConfig, port: number): void {
  const detected = detectPreferredHost();
  const endpoint = `ws://${detected.host}:${port}`;
  const link = encodePairingLink({
    name: cfg.name,
    endpoint,
    transport: detected.transport,
    authToken: cfg.authToken,
    defaultWorkspace: cfg.allowedWorkspaces[0]
  });

  console.log("Babel Node ready (direct LAN/Tailscale mode):");
  console.log(`  Node Name   : ${cfg.name}`);
  console.log(`  Endpoint    : ${endpoint} (${detected.transport})`);
  console.log(`  Workspaces  : ${cfg.allowedWorkspaces.join(", ")}`);
  console.log("\nPaste this 1-click pairing link into Babel Desktop -> Nodes:");
  console.log(`  ${link}\n`);
}

async function claimShortCode(
  cloudUrl: string,
  code: string,
  workspace: string
): Promise<{ nodeId: string; name: string; relayUrl: string; nodeToken: string; defaultWorkspace?: string | null }> {
  const res = await fetch(`${cloudUrl.replace(/\/+$/, "")}/api/relay/claim`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({
      code: code.trim(),
      hostname: os.hostname(),
      platform: process.platform,
      workspace
    })
  });
  const data = (await res.json().catch(() => ({}))) as {
    nodeId?: string;
    name?: string;
    relayUrl?: string;
    nodeToken?: string;
    defaultWorkspace?: string | null;
    error?: string;
  };
  if (!res.ok || !data.nodeId || !data.relayUrl || !data.nodeToken) {
    throw new Error(data.error || `Failed to claim pairing code (HTTP ${res.status})`);
  }
  return {
    nodeId: data.nodeId,
    name: data.name || os.hostname(),
    relayUrl: data.relayUrl,
    nodeToken: data.nodeToken,
    defaultWorkspace: data.defaultWorkspace
  };
}

function startSavedRelay(cfg: BabelNodeConfig): void {
  if (!cfg.relayUrl || !cfg.nodeId || !cfg.relayToken) {
    throw new Error("Node is not paired with Babel Cloud Relay yet.");
  }
  console.log(`  Node Name   : ${cfg.name}`);
  console.log(`  Node ID     : ${cfg.nodeId}`);
  console.log(`  Workspaces  : ${cfg.allowedWorkspaces.join(", ")}`);
  console.log(`  Status      : Connecting to ${cfg.relayUrl}...\n`);

  connectBabelNodeToRelay({
    relayUrl: cfg.relayUrl,
    nodeId: cfg.nodeId,
    token: cfg.relayToken,
    allowedWorkspaces: cfg.allowedWorkspaces,
    onLog: (m) => console.log(m)
  });
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const cmd = args[0] || "";
  const cfg = loadOrCreateConfig();
  const cloudUrl = (getFlag("--cloud") || cfg.cloudUrl || DEFAULT_CLOUD_URL).replace(/\/+$/, "");
  const workspaceOverride = getFlag("--workspace");
  if (workspaceOverride) {
    const resolved = path.resolve(workspaceOverride);
    if (!cfg.allowedWorkspaces.includes(resolved)) {
      cfg.allowedWorkspaces = [resolved, ...cfg.allowedWorkspaces];
      saveConfig(cfg);
    }
  }

  if (cmd === "--help" || cmd === "-h" || cmd === "help") {
    printBanner(cloudUrl);
    console.log("Usage:");
    console.log("  babel-node                              Interactive setup (or auto-connect if already paired)");
    console.log("  babel-node connect <BBL-XXXX-XXXX>      Pair with a short code from Babel Desktop -> Nodes");
    console.log("  babel-node status                       Show current paired node info");
    console.log("  babel-node reset                        Clear saved pairing configuration");
    console.log("  babel-node up                           Start local LAN/Tailscale mode (babel-pair://)");
    console.log("  babel-node start --relay <url> --node-id <id> --token <tok>");
    process.exit(0);
  }

  if (cmd === "status") {
    printBanner(cloudUrl);
    console.log(`  Config file : ${CONFIG_PATH}`);
    console.log(`  Node Name   : ${cfg.name}`);
    console.log(`  Node ID     : ${cfg.nodeId || "(not paired to cloud relay)"}`);
    console.log(`  Relay URL   : ${cfg.relayUrl || "(none)"}`);
    console.log(`  Workspaces  : ${cfg.allowedWorkspaces.join(", ")}\n`);
    process.exit(0);
  }

  if (cmd === "reset") {
    delete cfg.nodeId;
    delete cfg.relayUrl;
    delete cfg.relayToken;
    saveConfig(cfg);
    console.log("[babel-node] Cleared saved Cloud Relay pairing. Run `babel-node` to pair again.");
    process.exit(0);
  }

  if (cmd === "init" || cmd === "pair") {
    printPairingInfo(cfg, cfg.port);
    process.exit(0);
  }

  // `babel-node connect BBL-XXXX-XXXX` or `babel-node --code BBL-XXXX-XXXX`
  const directCode = cmd === "connect" ? args[1] : getFlag("--code");
  if (cmd === "connect" || directCode) {
    printBanner(cloudUrl);
    const code = directCode || (await ask("  Enter pairing code (from Babel Desktop -> Nodes): "));
    if (!code) {
      console.error("  Pairing code is required.");
      process.exit(1);
    }
    const workspace = workspaceOverride ? path.resolve(workspaceOverride) : cfg.allowedWorkspaces[0] || process.cwd();
    console.log(`  Claiming code ${code.toUpperCase()}...`);
    const claimed = await claimShortCode(cloudUrl, code, workspace);
    cfg.name = claimed.name;
    cfg.nodeId = claimed.nodeId;
    cfg.relayUrl = claimed.relayUrl;
    cfg.relayToken = claimed.nodeToken;
    cfg.cloudUrl = cloudUrl;
    if (claimed.defaultWorkspace && fs.existsSync(claimed.defaultWorkspace) && !cfg.allowedWorkspaces.includes(path.resolve(claimed.defaultWorkspace))) {
      cfg.allowedWorkspaces = [path.resolve(claimed.defaultWorkspace), ...cfg.allowedWorkspaces];
    }
    saveConfig(cfg);
    console.log(`  Paired! Node "${cfg.name}" is now linked to your Babel account.\n`);
    startSavedRelay(cfg);
    return;
  }

  if (cmd === "start") {
    const relayUrl = getFlag("--relay") || cfg.relayUrl;
    const nodeId = getFlag("--node-id") || cfg.nodeId;
    const relayToken = getFlag("--token") || cfg.relayToken;
    if (relayUrl && nodeId && relayToken) {
      printBanner(cloudUrl);
      connectBabelNodeToRelay({
        relayUrl,
        nodeId,
        token: relayToken,
        allowedWorkspaces: cfg.allowedWorkspaces,
        onLog: (m) => console.log(m)
      });
      return;
    }
  }

  if (cmd === "up") {
    printBanner(cloudUrl);
    const node = createBabelNodeServer(cfg);
    const port = await node.listen();
    printPairingInfo(cfg, port);
    return;
  }

  // Default interactive entrypoint: auto-reconnect if paired, otherwise ask for short pairing code!
  printBanner(cloudUrl);
  if (cfg.relayUrl && cfg.nodeId && cfg.relayToken) {
    startSavedRelay(cfg);
    return;
  }

  const code = await ask("  Enter pairing code (e.g. BBL-XXXX-XXXX) [blank = local LAN mode]: ");
  if (!code) {
    const node = createBabelNodeServer(cfg);
    const port = await node.listen();
    printPairingInfo(cfg, port);
    return;
  }

  const wsAnswer = await ask(`  Workspace directory [${cfg.allowedWorkspaces[0] || process.cwd()}]: `);
  const workspace = path.resolve(wsAnswer || cfg.allowedWorkspaces[0] || process.cwd());
  if (!fs.existsSync(workspace)) {
    fs.mkdirSync(workspace, { recursive: true });
  }
  cfg.allowedWorkspaces = Array.from(new Set([workspace, ...cfg.allowedWorkspaces]));

  console.log(`\n  Claiming code ${code.toUpperCase()}...`);
  const claimed = await claimShortCode(cloudUrl, code, workspace);
  cfg.name = claimed.name;
  cfg.nodeId = claimed.nodeId;
  cfg.relayUrl = claimed.relayUrl;
  cfg.relayToken = claimed.nodeToken;
  cfg.cloudUrl = cloudUrl;
  saveConfig(cfg);
  console.log(`  Paired! Node "${cfg.name}" is now linked to your Babel account.\n`);
  startSavedRelay(cfg);
}

main().catch((err) => {
  console.error(`[babel-node] error: ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
});
