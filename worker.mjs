// Cloudflare Workers entry for Nusantara Desk miner.
// Same handlers as server.mjs (Node) via handleRequest. One honest exception:
// /ssl needs a raw TLS handshake with peer-certificate access, which Workers
// does not expose, so on Workers it fails closed with 501 and
// SSL_VERIFICATION_CERT must NOT be declared in miner.yaml for a Workers
// deployment (19 intents). On a Node host (Render/VPS) server.mjs serves all 20.
import { handleRequest } from "./server.mjs";

export default {
  async fetch(request) {
    const u = new URL(request.url);
    if (u.pathname === "/ssl") {
      return Response.json(
        { error: "SSL_VERIFICATION_CERT is not served by this Workers deployment (no peer-certificate access); intent not declared in miner.yaml", verdict: "unknown", confidence: 0, as_of: new Date().toISOString() },
        { status: 501, headers: { "access-control-allow-origin": "*" } },
      );
    }
    const bodyText = request.method === "POST" ? await request.text() : "";
    const { status, body } = await handleRequest(u.pathname, u.searchParams, request.method, bodyText);
    return Response.json(body, { status, headers: { "access-control-allow-origin": "*" } });
  },
};
