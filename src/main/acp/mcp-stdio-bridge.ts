/**
 * Lightweight stdio-to-HTTP MCP bridge for ACP harnesses that only support `stdio` MCP servers.
 * Spawned with `ELECTRON_RUN_AS_NODE=1` and forwards newline-delimited JSON-RPC frames to Cecilia's loopback server.
 */
import { createInterface } from 'node:readline';

const rawEndpointUrl = process.env.CECILIA_MCP_URL?.trim();
const rawBearerToken = process.env.CECILIA_MCP_TOKEN?.trim();

if (!rawEndpointUrl || !rawBearerToken) {
  process.stderr.write('Missing CECILIA_MCP_URL or CECILIA_MCP_TOKEN\n');
  process.exit(1);
}

const endpointUrl: string = rawEndpointUrl;
const bearerToken: string = rawBearerToken;

let mcpSessionId: string | undefined;

async function forwardLine(line: string): Promise<void> {
  const trimmed = line.trim();
  if (!trimmed) return;

  let parsedId: string | number | null | undefined;
  try {
    const parsed = JSON.parse(trimmed) as { id?: string | number | null };
    parsedId = parsed?.id;
  } catch {
    process.stdout.write(
      `${JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Parse error' } })}\n`,
    );
    return;
  }

  try {
    const headers: Record<string, string> = {
      'Content-Type': 'application/json',
      Accept: 'application/json',
      Authorization: `Bearer ${bearerToken}`,
    };
    if (mcpSessionId) {
      headers['Mcp-Session-Id'] = mcpSessionId;
    }

    const response = await fetch(endpointUrl, {
      method: 'POST',
      headers,
      body: trimmed,
    });

    const headerSessionId = response.headers.get('mcp-session-id');
    if (headerSessionId) {
      mcpSessionId = headerSessionId;
    }

    if (response.status === 202) return;
    const text = await response.text();
    if (!text.trim()) return;
    process.stdout.write(`${text.trim()}\n`);
  } catch (error) {
    if (parsedId !== undefined) {
      const message = error instanceof Error ? error.message : 'MCP bridge request failed';
      process.stdout.write(`${JSON.stringify({ jsonrpc: '2.0', id: parsedId, error: { code: -32603, message } })}\n`);
    }
  }
}

const rl = createInterface({ input: process.stdin, crlfDelay: Number.POSITIVE_INFINITY });
let chain: Promise<void> = Promise.resolve();

rl.on('line', (line) => {
  chain = chain.then(() => forwardLine(line));
});

rl.on('close', () => {
  void chain.finally(() => process.exit(0));
});
