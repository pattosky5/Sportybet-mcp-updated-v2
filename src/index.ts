import express, { Request, Response, NextFunction } from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SportyBetClient } from "./client.js";
import { registerTools } from "./tools.js";

const sharedClient = new SportyBetClient();

function createMcpServer(): McpServer {
  const server = new McpServer({
    name: "sportybet-mcp",
    version: "2.1.0",
  });
  registerTools(server, sharedClient);
  return server;
}

async function startStdio(): Promise<void> {
  const server = createMcpServer();
  const transport = new StdioServerTransport();
  await server.connect(transport);
  console.error("[sportybet-mcp] Running in stdio mode");
}

async function startHttp(): Promise<void> {
  const app = express();

  // CORS support for browser/remote MCP clients
  app.use((req: Request, res: Response, next: NextFunction) => {
    res.setHeader("Access-Control-Allow-Origin", "*");
    res.setHeader("Access-Control-Allow-Methods", "GET, POST, DELETE, OPTIONS");
    res.setHeader(
      "Access-Control-Allow-Headers",
      "Content-Type, Accept, Authorization, mcp-session-id, mcp-protocol-version"
    );
    if (req.method === "OPTIONS") {
      res.status(204).end();
      return;
    }
    next();
  });

  app.use(express.json({ limit: "1mb" }));

  // Health check endpoint for AWS / Render
  app.get(["/", "/health"], (_req: Request, res: Response) => {
    res.status(200).json({
      status: "ok",
      service: "sportybet-mcp",
      version: "2.1.0",
      endpoint: "/mcp",
    });
  });

  app.get("/api/slate", async (req: Request, res: Response) => {
    try {
      const sport = (String(req.query.sport || "football") as any);
      const hours = Math.min(Math.max(Number(req.query.hours || 36), 1), 168);
      const fixtures = await sharedClient.fetchUpcomingEvents(sport, "ng", hours);
      const events = fixtures.map((f) => ({
        id: f.eventId,
        h: f.homeTeam,
        a: f.awayTeam,
        ts: f.startEpochMs,
      }));
      res.status(200).json({ count: events.length, events });
    } catch (err: any) {
      res.status(500).json({ error: err?.message || String(err) });
    }
  });

  // Streamable HTTP MCP endpoint
  app.all("/mcp", async (req: Request, res: Response) => {
    res.setHeader("Cache-Control", "no-cache, no-transform");
    res.setHeader("X-Accel-Buffering", "no");

    // Ensure Accept header satisfies MCP SDK StreamableHTTP validation
    const accept = req.headers["accept"] || "";
    if (!accept.includes("application/json") || !accept.includes("text/event-stream")) {
      req.headers["accept"] = "application/json, text/event-stream";
    }

    if (req.method === "GET" || req.method === "DELETE") {
      res.status(405).set("Allow", "POST").json({
        jsonrpc: "2.0",
        error: { code: -32000, message: "Method not allowed. Use POST /mcp." },
        id: null,
      });
      return;
    }

    if (req.method !== "POST") {
      res.status(405).end();
      return;
    }

    const server = createMcpServer();
    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
      enableJsonResponse: true,
    });

    res.on("close", () => {
      transport.close().catch(() => {});
      server.close().catch(() => {});
    });

    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err: unknown) {
      const message = err instanceof Error ? err.message : "Unknown MCP error";
      console.error("[sportybet-mcp] Request error:", message);
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: "2.0",
          error: { code: -32603, message: "Internal MCP error" },
          id: null,
        });
      }
    }
  });

  const port = Number(process.env.PORT) || 3000;
  app.listen(port, "0.0.0.0", () => {
    console.error(`[sportybet-mcp] HTTP server listening on 0.0.0.0:${port}/mcp`);
  });
}

// Defaults to HTTP when PORT, RENDER, or --http is set; otherwise stdio
const useHttp =
  process.argv.includes("--http") ||
  process.env.MCP_TRANSPORT === "http" ||
  Boolean(process.env.PORT) ||
  Boolean(process.env.RENDER);

if (useHttp) {
  startHttp().catch((err) => {
    console.error("Fatal HTTP startup error:", err);
    process.exit(1);
  });
} else {
  startStdio().catch((err) => {
    console.error("Fatal stdio startup error:", err);
    process.exit(1);
  });
}
