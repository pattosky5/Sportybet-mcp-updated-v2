import express from "express";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { SportyBetClient } from "./client.js";
import { log } from "./logger.js";
import { registerTools } from "./tools.js";

const app = express();
app.use(express.json());

const client = new SportyBetClient();

app.get("/", (_req, res) => {
  res.json({ status: "ok", server: "sportybet-mcp-v2", endpoint: "/mcp" });
});

app.post("/mcp", async (req, res) => {
  try {
    const server = new McpServer({
      name: "sportybet-mcp-v2",
      version: "2.1.0",
    });
    registerTools(server, client);

    const transport = new StreamableHTTPServerTransport({
      sessionIdGenerator: undefined,
    });

    res.on("close", () => {
      transport.close();
      server.close();
    });

    await server.connect(transport);
    await transport.handleRequest(req, res, req.body);
  } catch (err: any) {
    log("error", "mcp_request_error", { message: err?.message });
    if (!res.headersSent) {
      res.status(500).json({ error: "Internal MCP error" });
    }
  }
});

const port = Number(process.env.PORT) || 3000;
app.listen(port, "0.0.0.0", () => {
  log("info", "sportybet_mcp_v2_1_started", { transport: "streamable-http", port });
});
