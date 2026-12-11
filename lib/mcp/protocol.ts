/**
 * A minimal MCP server over Streamable HTTP, stateless (pure, tested).
 *
 * Hand-rolled on purpose: the connector only lists and calls read-only tools,
 * and the whole protocol surface that needs is `initialize`, `ping`,
 * `tools/list`, `tools/call` and notifications. That is ~100 lines of
 * JSON-RPC, against two SDK packages and their transitive dependencies on a
 * route that reads the athlete's health data. No sessions (no
 * `Mcp-Session-Id`), no server-to-client requests, no SSE: every POST gets
 * one JSON response, which is what a Vercel function does well.
 *
 * Spec: https://modelcontextprotocol.io/specification/2025-06-18/basic/transports
 */

export const SUPPORTED_PROTOCOL_VERSIONS = ['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05'] as const;
export const LATEST_PROTOCOL_VERSION = SUPPORTED_PROTOCOL_VERSIONS[0];

export const SERVER_INFO = { name: 'runcoach', title: 'RunCoach', version: '1.0.0' };

export const SERVER_INSTRUCTIONS =
  "Read-only access to Ido's RunCoach app: his runs (synced from Garmin via intervals.icu, " +
  'and Strava), the active training plan, the season plan toward his July 2027 race, recovery ' +
  'data and the coach\'s weekly reviews. Start with get_training_status. Dates are Israel time; ' +
  'weeks run Sunday to Saturday. Null means not measured, never zero.';

export interface ToolDefinition {
  name: string;
  title: string;
  description: string;
  inputSchema: { type: 'object'; properties: Record<string, unknown>; required?: string[]; additionalProperties?: boolean };
  annotations: { readOnlyHint: true; openWorldHint: false; idempotentHint: true; destructiveHint: false; title?: string };
}

export interface ToolContext {
  userId: string;
}

/** A tool returns any JSON-able value; it is sent as text and as structured content. */
export type ToolHandler = (args: Record<string, unknown>, ctx: ToolContext) => Promise<unknown>;

export interface Tool {
  definition: ToolDefinition;
  handler: ToolHandler;
}

/** Thrown by a handler for a bad argument: becomes a tool error the model can read and fix. */
export class ToolInputError extends Error {}

interface JsonRpcRequest {
  jsonrpc: '2.0';
  id?: string | number | null;
  method: string;
  params?: Record<string, unknown>;
}

export interface JsonRpcResponse {
  jsonrpc: '2.0';
  id: string | number | null;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

export const RPC = {
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
} as const;

const err = (id: JsonRpcResponse['id'], code: number, message: string): JsonRpcResponse => ({
  jsonrpc: '2.0', id, error: { code, message },
});

function isRequest(m: unknown): m is JsonRpcRequest {
  if (!m || typeof m !== 'object') return false;
  const o = m as Record<string, unknown>;
  return o.jsonrpc === '2.0' && typeof o.method === 'string';
}

/**
 * Handle one POSTed message. Returns the response to send, or null for a
 * notification / a response from the client (HTTP 202, no body).
 */
export async function handleMessage(
  message: unknown,
  tools: Tool[],
  ctx: ToolContext,
  log: (msg: string, e: unknown) => void = (m, e) => console.error(m, e),
): Promise<JsonRpcResponse | null> {
  if (Array.isArray(message)) {
    // Batching was removed from the protocol in 2025-06-18; nobody sends it to a stateless server.
    return err(null, RPC.INVALID_REQUEST, 'Batched requests are not supported');
  }
  if (!isRequest(message)) {
    const o = message as Record<string, unknown> | null;
    // A JSON-RPC response or error from the client (we never ask it anything): accept and ignore.
    if (o && o.jsonrpc === '2.0' && ('result' in o || 'error' in o)) return null;
    return err(null, RPC.INVALID_REQUEST, 'Invalid JSON-RPC message');
  }

  const isNotification = message.id === undefined;
  if (isNotification) return null;
  const id = message.id ?? null;
  const params = message.params ?? {};

  switch (message.method) {
    case 'initialize': {
      const requested = typeof params.protocolVersion === 'string' ? params.protocolVersion : '';
      const protocolVersion = (SUPPORTED_PROTOCOL_VERSIONS as readonly string[]).includes(requested)
        ? requested
        : LATEST_PROTOCOL_VERSION;
      return {
        jsonrpc: '2.0', id,
        result: {
          protocolVersion,
          capabilities: { tools: { listChanged: false } },
          serverInfo: SERVER_INFO,
          instructions: SERVER_INSTRUCTIONS,
        },
      };
    }
    case 'ping':
      return { jsonrpc: '2.0', id, result: {} };
    case 'tools/list':
      return { jsonrpc: '2.0', id, result: { tools: tools.map((t) => t.definition) } };
    case 'tools/call': {
      const name = params.name;
      const tool = tools.find((t) => t.definition.name === name);
      if (!tool) return err(id, RPC.INVALID_PARAMS, `Unknown tool: ${String(name)}`);
      const args = params.arguments && typeof params.arguments === 'object' && !Array.isArray(params.arguments)
        ? (params.arguments as Record<string, unknown>)
        : {};
      try {
        const value = await tool.handler(args, ctx);
        return {
          jsonrpc: '2.0', id,
          result: {
            content: [{ type: 'text', text: JSON.stringify(value, null, 1) }],
            // structuredContent must be an object.
            ...(value && typeof value === 'object' && !Array.isArray(value) ? { structuredContent: value } : {}),
            isError: false,
          },
        };
      } catch (e) {
        // Input problems are the model's to fix; anything else is ours, and its
        // detail (SQL, stack) stays in the server log.
        const text = e instanceof ToolInputError ? e.message : 'The RunCoach database could not be read just now. Try again shortly.';
        if (!(e instanceof ToolInputError)) log(`mcp tool ${String(name)} failed:`, e);
        return { jsonrpc: '2.0', id, result: { content: [{ type: 'text', text }], isError: true } };
      }
    }
    default:
      return err(id, RPC.METHOD_NOT_FOUND, `Method not found: ${message.method}`);
  }
}

// ─────────────────────────────────────────────────────────────────────────
// Argument helpers. Small and strict: a wrong type is a ToolInputError with a
// message the model can act on, never a silent default.
// ─────────────────────────────────────────────────────────────────────────

export function intArg(args: Record<string, unknown>, key: string, def: number, min: number, max: number): number {
  const v = args[key];
  if (v === undefined || v === null) return def;
  const n = typeof v === 'string' && v.trim() !== '' ? Number(v) : v;
  if (typeof n !== 'number' || !Number.isInteger(n)) throw new ToolInputError(`${key} must be a whole number`);
  if (n < min || n > max) throw new ToolInputError(`${key} must be between ${min} and ${max}`);
  return n;
}

export function stringArg(args: Record<string, unknown>, key: string, opts: { required?: boolean; pattern?: RegExp; max?: number } = {}): string | null {
  const v = args[key];
  if (v === undefined || v === null || v === '') {
    if (opts.required) throw new ToolInputError(`${key} is required`);
    return null;
  }
  if (typeof v !== 'string') throw new ToolInputError(`${key} must be a string`);
  if (opts.max && v.length > opts.max) throw new ToolInputError(`${key} is too long`);
  if (opts.pattern && !opts.pattern.test(v)) throw new ToolInputError(`${key} has the wrong format`);
  return v;
}
