/// <reference types="node" />
/**
 * Happy MCP STDIO Bridge
 *
 * A transparent STDIO ↔ HTTP proxy for the session's Happy MCP server.
 *
 * Codex's app-server only speaks MCP over a stdio command, while the session's MCP server is an
 * in-process HTTP server. This bridge used to expose exactly one tool (`change_title`), so every
 * tool added to the server afterwards — `send_to_peer`, the A2A inbox tools — was invisible to
 * Codex even though the server listed it: the model never saw the tool, and no amount of restarting
 * the session helped. Proxying `tools/list` and `tools/call` means the set the model sees is
 * whatever the server actually has, with no second registration to keep in step.
 *
 * Configure the target HTTP MCP URL via env var `HAPPY_HTTP_MCP_URL` or
 * via CLI flag `--url <http://127.0.0.1:PORT>`.
 *
 * Note: This process must not print to stdout as it would break MCP STDIO.
 */

import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

function parseArgs(argv: string[]): { url: string | null } {
  let url: string | null = null;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--url' && i + 1 < argv.length) {
      url = argv[i + 1];
      i++;
    }
  }
  return { url };
}

async function main() {
  // Resolve target HTTP MCP URL
  const { url: urlFromArgs } = parseArgs(process.argv.slice(2));
  const baseUrl = urlFromArgs || process.env.HAPPY_HTTP_MCP_URL || '';

  if (!baseUrl) {
    // Write to stderr; never stdout.
    process.stderr.write(
      '[happy-mcp] Missing target URL. Set HAPPY_HTTP_MCP_URL or pass --url <http://127.0.0.1:PORT>\n'
    );
    process.exit(2);
  }

  let httpClient: Client | null = null;

  async function ensureHttpClient(): Promise<Client> {
    if (httpClient) return httpClient;
    const client = new Client(
      { name: 'happy-stdio-bridge', version: '1.0.0' },
      { capabilities: {} }
    );

    const transport = new StreamableHTTPClientTransport(new URL(baseUrl));
    await client.connect(transport);
    httpClient = client;
    return client;
  }

  /**
   * Runs one request against the HTTP server, dropping the connection on a transport failure so
   * the next request reconnects. A tool that answers `isError` is not a failure here: that is the
   * tool's own verdict and travels back unchanged.
   */
  async function withHttpClient<T>(run: (client: Client) => Promise<T>): Promise<T> {
    try {
      return await run(await ensureHttpClient());
    } catch (error) {
      httpClient = null;
      throw error;
    }
  }

  const server = new Server(
    { name: 'Happy MCP Bridge', version: '1.0.0' },
    { capabilities: { tools: {} } }
  );

  // The list is the server's list. Codex builds the model's tool catalog from this answer, so a
  // tool missing here does not exist as far as the agent is concerned.
  server.setRequestHandler(ListToolsRequestSchema, async () => {
    return await withHttpClient((client) => client.listTools());
  });

  server.setRequestHandler(CallToolRequestSchema, async (request) => {
    const { name, arguments: args } = request.params;
    return await withHttpClient((client) => client.callTool({ name, arguments: args ?? {} }));
  });

  // Start STDIO transport
  const stdio = new StdioServerTransport();
  await server.connect(stdio);
}

// Start and surface fatal errors to stderr only
main().catch((err) => {
  try {
    process.stderr.write(`[happy-mcp] Fatal: ${err instanceof Error ? err.message : String(err)}\n`);
  } finally {
    process.exit(1);
  }
});
