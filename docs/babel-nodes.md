# Babel Nodes — Multi-Machine Remote Control

`babel-node` turns any secondary computer, homelab server, VPS, or container running Node 22+ into a remote machine controllable from Babel Desktop.

## 1. Initialize and Start on the Remote Machine

```bash
node apps/node/dist/cli.js init
node apps/node/dist/cli.js start
```

`init` generates `~/.babel-node/config.json` with a random bearer token and an explicit `allowedWorkspaces` allowlist. Remote commands and agent tasks can never escape `allowedWorkspaces`.

## 2. Pair Inside Babel Desktop

1. Open **Nodes** in the Sidebar and click **Pair Remote Machine**.
2. Choose your transport:
   - **LAN / Direct (`ws://`)**
   - **Tailscale / WireGuard (`ws://100.x.y.z:8790`)**
   - **Auto SSH Tunnel (`ssh-tunnel`)**: Babel spawns `ssh -N -L ...` using your `~/.ssh/config` so you never need to expose inbound ports on remote servers.
3. Paste the Endpoint URL and Auth Token, then click **Connect**.

Once online, you can start dedicated chat sessions targeting that machine, run quick commands, schedule Automations on it, or let your local agent spawn sub-tasks remotely via `babel_remote_spawn`.
