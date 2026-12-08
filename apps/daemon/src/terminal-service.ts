import { spawn, type ChildProcess } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { WebSocket } from "ws";

interface TerminalSession {
  id: string;
  cwd: string;
  nodeId: string;
  child: ChildProcess;
  outputRing: string;
  clients: Set<WebSocket>;
}

/**
 * Interactive local shell multiplexer over WebSocket with zero native C++ build dependencies.
 * Keeps a rolling output ring buffer so the AI agent can also read terminal state or send commands
 * visible live inside Babel's Integrated Terminal pane.
 */
export class TerminalService {
  private readonly sessions = new Map<string, TerminalSession>();

  private resolveShell(): { command: string; args: string[] } {
    if (process.platform === "win32") {
      return { command: "powershell.exe", args: ["-NoLogo", "-NoExit", "-Command", "-"] };
    }
    const sh = process.env.SHELL || "/bin/bash";
    return { command: sh, args: ["-i"] };
  }

  attachClient(ws: WebSocket, options: { terminalId?: string; cwd: string; nodeId?: string }): string {
    const requestedId = options.terminalId?.trim();
    let session = requestedId ? this.sessions.get(requestedId) : undefined;

    if (!session) {
      const id = requestedId || `term_${crypto.randomBytes(5).toString("hex")}`;
      const safeCwd = fs.existsSync(options.cwd) ? path.resolve(options.cwd) : process.cwd();
      const { command, args } = this.resolveShell();

      const child = spawn(command, args, {
        cwd: safeCwd,
        env: { ...process.env, TERM: "xterm-256color", FORCE_COLOR: "1" },
        shell: false,
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"]
      });

      session = {
        id,
        cwd: safeCwd,
        nodeId: options.nodeId || "local",
        child,
        outputRing: "",
        clients: new Set()
      };
      this.sessions.set(id, session);

      const pushOutput = (chunk: string) => {
        if (!session) return;
        const normalized = chunk.replace(/\r?\n/g, "\r\n");
        session.outputRing = (session.outputRing + chunk).slice(-32_000);
        const frame = JSON.stringify({ type: "output", terminalId: id, data: normalized });
        for (const client of session.clients) {
          if (client.readyState === 1) client.send(frame);
        }
      };

      child.stdout?.setEncoding("utf8");
      child.stdout?.on("data", pushOutput);
      child.stderr?.setEncoding("utf8");
      child.stderr?.on("data", pushOutput);

      child.on("close", (code) => {
        pushOutput(`\n[process exited with code ${code ?? 0}]\n`);
        this.sessions.delete(id);
      });

      pushOutput(`Babel Terminal (${safeCwd})\n`);
    }

    session.clients.add(ws);
    ws.send(
      JSON.stringify({
        type: "ready",
        terminalId: session.id,
        cwd: session.cwd,
        nodeId: session.nodeId,
        history: session.outputRing.replace(/\r?\n/g, "\r\n")
      })
    );

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(String(raw)) as { type?: string; data?: string };
        if (msg.type === "input" && typeof msg.data === "string" && session?.child.stdin?.writable) {
          if (msg.data === "\u0003") {
            session.child.kill("SIGINT");
          } else {
            const line = msg.data.replace(/\r/g, "\n");
            session.child.stdin.write(line, "utf8");
          }
        }
      } catch {
        // ignore invalid WS frames
      }
    });

    ws.on("close", () => {
      session?.clients.delete(ws);
    });

    return session.id;
  }

  readRecentOutput(terminalId?: string, maxChars = 4000): { terminalId: string | null; output: string } {
    const target = terminalId
      ? this.sessions.get(terminalId)
      : Array.from(this.sessions.values())[0];
    if (!target) {
      return { terminalId: null, output: "No active integrated terminal session is open." };
    }
    return { terminalId: target.id, output: target.outputRing.slice(-maxChars) };
  }

  sendCommand(command: string, terminalId?: string): { ok: boolean; detail: string } {
    const target = terminalId
      ? this.sessions.get(terminalId)
      : Array.from(this.sessions.values())[0];
    if (!target || !target.child.stdin?.writable) {
      return { ok: false, detail: "No active integrated terminal session is open." };
    }
    target.child.stdin.write(`${command.trim()}\n`, "utf8");
    return { ok: true, detail: `Sent command to terminal ${target.id}` };
  }

  closeAll(): void {
    for (const s of this.sessions.values()) {
      try {
        s.child.kill();
      } catch {
        /* ignore */
      }
    }
    this.sessions.clear();
  }
}
