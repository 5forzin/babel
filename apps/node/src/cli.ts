#!/usr/bin/env node
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createBabelNodeServer, type BabelNodeConfig } from "./server.js";

const CONFIG_DIR = path.join(os.homedir(), ".babel-node");
const CONFIG_PATH = path.join(CONFIG_DIR, "config.json");

function loadOrCreateConfig(): BabelNodeConfig {
  fs.mkdirSync(CONFIG_DIR, { recursive: true });
  if (fs.existsSync(CONFIG_PATH)) {
    return JSON.parse(fs.readFileSync(CONFIG_PATH, "utf8")) as BabelNodeConfig;
  }
  const initial: BabelNodeConfig = {
    name: os.hostname(),
    bindHost: "127.0.0.1",
    port: 8790,
    authToken: `bn_${crypto.randomBytes(24).toString("hex")}`,
    allowedWorkspaces: [process.cwd()]
  };
  fs.writeFileSync(CONFIG_PATH, JSON.stringify(initial, null, 2), { encoding: "utf8", mode: 0o600 });
  return initial;
}

const cmd = process.argv[2] || "start";

if (cmd === "init" || cmd === "pair") {
  const cfg = loadOrCreateConfig();
  console.log("Babel Node configuration ready:");
  console.log(`  Config file : ${CONFIG_PATH}`);
  console.log(`  Node Name   : ${cfg.name}`);
  console.log(`  Endpoint    : ws://${cfg.bindHost}:${cfg.port}`);
  console.log(`  Auth Token  : ${cfg.authToken}`);
  console.log(`  Workspaces  : ${cfg.allowedWorkspaces.join(", ")}`);
  console.log("\nPaste the Endpoint and Auth Token into Babel Desktop -> Nodes -> Pair Remote Machine.");
  process.exit(0);
}

if (cmd === "start") {
  const cfg = loadOrCreateConfig();
  const node = createBabelNodeServer(cfg);
  node.listen().then((port) => {
    console.log(`[babel-node] "${cfg.name}" listening on ws://${cfg.bindHost}:${port}`);
    console.log(`[babel-node] allowed workspaces: ${cfg.allowedWorkspaces.join(", ")}`);
  });
} else {
  console.log("Usage: babel-node <init|pair|start>");
}
