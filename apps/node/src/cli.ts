#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { encodePairingLink } from "@babel-harness/contracts";
import { connectBabelNodeToRelay, createBabelNodeServer, detectPreferredHost, type BabelNodeConfig } from "./server.js";

const CONFIG_DIR = path.join(os.homedir(), ".babel-node");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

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
    allowedWorkspaces: [process.cwd()]
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(initial, null, 2), { encoding: "utf8", mode: 0o600 });
  return initial;
}

function getFlag(name: string): string | undefined {
  const idx = process.argv.indexOf(name);
  return idx >= 0 ? process.argv[idx + 1] : undefined;
}

const cmd = process.argv[2] || "up";
const cfg = loadOrCreateConfig();

function printPairingInfo(port: number): void {
  const detected = detectPreferredHost();
  const endpoint = `ws://${detected.host}:${port}`;
  const link = encodePairingLink({
    name: cfg.name,
    endpoint,
    transport: detected.transport,
    authToken: cfg.authToken,
    defaultWorkspace: cfg.allowedWorkspaces[0]
  });

  console.log("\nBabel Node ready:");
  console.log(`  Node Name   : ${cfg.name}`);
  console.log(`  Endpoint    : ${endpoint} (${detected.transport})`);
  console.log(`  Workspaces  : ${cfg.allowedWorkspaces.join(", ")}`);
  console.log("\nPaste this 1-click pairing link into Babel Desktop -> Nodes:");
  console.log(`  ${link}\n`);
}

if (cmd === "init" || cmd === "pair") {
  printPairingInfo(cfg.port);
  process.exit(0);
}

if (cmd === "start" || cmd === "up") {
  const relayUrl = getFlag("--relay");
  const nodeId = getFlag("--node-id");
  const relayToken = getFlag("--token");

  if (relayUrl && nodeId && relayToken) {
    connectBabelNodeToRelay({
      relayUrl,
      nodeId,
      token: relayToken,
      allowedWorkspaces: cfg.allowedWorkspaces,
      onLog: (m) => console.log(m)
    });
  } else {
    const node = createBabelNodeServer(cfg);
    node.listen().then((port) => {
      printPairingInfo(port);
    });
  }
} else {
  console.log("Usage:");
  console.log("  babel-node up                                          # Start local/LAN/Tailscale node + print babel-pair:// link");
  console.log("  babel-node init                                        # Generate config & print babel-pair:// link");
  console.log("  babel-node start --relay <wss-url> --node-id <id> --token <tok>  # Connect via Babel Cloud Relay");
}
