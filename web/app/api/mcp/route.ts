import { handleMcpRequest, mcpMethodNotAllowed } from "@/lib/mcp";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";
/** The wrapped REST call is capped at 30s; leave room for the function. */
export const maxDuration = 60;

/**
 * MCP Streamable HTTP endpoint. Stateless: every POST carries its own bearer
 * token and its own JSON-RPC message; there is no `Mcp-Session-Id`.
 */
export async function POST(request: Request): Promise<Response> {
  return handleMcpRequest(request);
}

/** GET and DELETE are not part of the stateless Streamable HTTP surface. */
export function GET(): Response {
  return mcpMethodNotAllowed();
}

export function DELETE(): Response {
  return mcpMethodNotAllowed();
}
