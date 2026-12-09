import type { WebSocket } from "ws";

interface RelayRoom {
  nodeId: string;
  userId: string;
  nodeSocket: WebSocket | null;
  clients: Set<WebSocket>;
  lastTelemetry: string | null;
}

/**
 * In-memory WebSocket Relay pairing outbound `babel-node` daemons behind NAT/CGNAT
 * with authenticated Babel Desktop clients belonging to the same Babel Cloud account.
 */
export class BabelRelayHub {
  private readonly rooms = new Map<string, RelayRoom>();

  private getOrCreateRoom(nodeId: string, userId: string): RelayRoom {
    let room = this.rooms.get(nodeId);
    if (!room) {
      room = { nodeId, userId, nodeSocket: null, clients: new Set(), lastTelemetry: null };
      this.rooms.set(nodeId, room);
    }
    return room;
  }

  attachNode(nodeId: string, userId: string, ws: WebSocket, onSeen?: () => void): void {
    const room = this.getOrCreateRoom(nodeId, userId);
    if (room.nodeSocket && room.nodeSocket !== ws) {
      try {
        room.nodeSocket.close(1000, "Replaced by newer connection");
      } catch {
        /* ignore */
      }
    }
    room.nodeSocket = ws;
    onSeen?.();

    ws.on("message", (raw) => {
      const text = String(raw);
      try {
        const parsed = JSON.parse(text) as { type?: string };
        if (parsed.type === "telemetry") {
          room.lastTelemetry = text;
          onSeen?.();
        }
      } catch {
        /* forward raw */
      }
      for (const client of room.clients) {
        if (client.readyState === 1) client.send(text);
      }
    });

    ws.on("close", () => {
      if (room.nodeSocket === ws) {
        room.nodeSocket = null;
      }
    });
  }

  attachClient(nodeId: string, userId: string, ws: WebSocket): void {
    const room = this.getOrCreateRoom(nodeId, userId);
    room.clients.add(ws);

    if (room.lastTelemetry && ws.readyState === 1) {
      ws.send(room.lastTelemetry);
    } else if (!room.nodeSocket && ws.readyState === 1) {
      ws.send(JSON.stringify({ type: "relay.status", online: false, detail: "Remote node is not connected to relay yet." }));
    }

    ws.on("message", (raw) => {
      const text = String(raw);
      if (room.nodeSocket && room.nodeSocket.readyState === 1) {
        room.nodeSocket.send(text);
      } else {
        try {
          const parsed = JSON.parse(text) as { type?: string; requestId?: string };
          if (parsed.type === "rpc.request" && parsed.requestId && ws.readyState === 1) {
            ws.send(
              JSON.stringify({
                type: "rpc.response",
                requestId: parsed.requestId,
                ok: false,
                error: "Remote Babel Node is currently offline on Babel Relay."
              })
            );
          }
        } catch {
          /* ignore */
        }
      }
    });

    ws.on("close", () => {
      room.clients.delete(ws);
    });
  }

  isNodeOnline(nodeId: string): boolean {
    const room = this.rooms.get(nodeId);
    return Boolean(room?.nodeSocket && room.nodeSocket.readyState === 1);
  }

  closeAll(): void {
    for (const room of this.rooms.values()) {
      try {
        room.nodeSocket?.terminate();
      } catch {
        /* ignore */
      }
      for (const c of room.clients) {
        try {
          c.terminate();
        } catch {
          /* ignore */
        }
      }
    }
    this.rooms.clear();
  }
}
