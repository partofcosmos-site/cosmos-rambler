/**
 * SSRF-safe Streamable HTTP MCP Proxy for Part of Cosmos / Savantix / Your Name
 * Forwards JSON-RPC 2.0 MCP calls (initialize, tools/list, tools/call) to public HTTPS MCP servers
 * so browser-side Cosmos Rambler & /ai/ Studio can connect any MCP without CORS blocks.
 */
const ALLOWED_ORIGINS = new Set([
  'https://your-site.example.com',
  'https://your-site.example.com',
  'https://your-app.example.com',
  'http://localhost:3000',
  'http://127.0.0.1:18805',
]);

function corsHeaders(request) {
  const origin = request.headers.get('Origin') || '';
  const allowOrigin = ALLOWED_ORIGINS.has(origin) ? origin : 'https://your-site.example.com';
  return {
    'Access-Control-Allow-Origin': allowOrigin,
    'Access-Control-Allow-Methods': 'POST, OPTIONS',
    'Access-Control-Allow-Headers': 'Content-Type, Authorization, Mcp-Session-Id',
    'Access-Control-Expose-Headers': 'Mcp-Session-Id',
    'Vary': 'Origin',
  };
}

function isBlockedHost(hostname) {
  const h = (hostname || '').toLowerCase().replace(/^\[|\]$/g, '');
  if (!h || h === 'localhost' || h.endsWith('.local') || h.endsWith('.internal')) return true;
  if (/^(127\.|10\.|192\.168\.|169\.254\.|0\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(h)) return true;
  if (/^172\.(1[6-9]|2\d|3[0-1])\./.test(h)) return true;
  if (h === '::1' || h.startsWith('fc') || h.startsWith('fd') || h.startsWith('fe80:')) return true;
  return false;
}

export async function onRequestOptions({ request }) {
  return new Response(null, { status: 204, headers: corsHeaders(request) });
}

export async function onRequestPost({ request }) {
  const cors = corsHeaders(request);
  try {
    const body = await request.json();
    const targetUrl = String(body?.url || '').trim();
    const rpcPayload = body?.payload;
    const token = body?.token ? String(body.token).trim() : '';
    const sessionId = body?.sessionId ? String(body.sessionId).trim() : '';

    let parsed;
    try {
      parsed = new URL(targetUrl);
    } catch {
      return Response.json({ ok: false, error: 'Invalid MCP server URL.' }, { status: 400, headers: cors });
    }
    if (parsed.protocol !== 'https:' || isBlockedHost(parsed.hostname)) {
      return Response.json(
        { ok: false, error: 'Only public HTTPS MCP endpoints are allowed.' },
        { status: 403, headers: cors }
      );
    }

    const headers = {
      'Content-Type': 'application/json',
      'Accept': 'application/json, text/event-stream',
    };
    if (token) headers['Authorization'] = token.startsWith('Bearer ') ? token : `Bearer ${token}`;
    if (sessionId) headers['Mcp-Session-Id'] = sessionId;

    const upstream = await fetch(parsed.toString(), {
      method: 'POST',
      headers,
      body: JSON.stringify(rpcPayload),
    });

    const respSession = upstream.headers.get('Mcp-Session-Id') || sessionId || '';
    const ct = (upstream.headers.get('Content-Type') || '').toLowerCase();
    const rawText = await upstream.text();

    let data = null;
    if (ct.includes('text/event-stream')) {
      const lines = rawText.split(/\r?\n/);
      for (let i = lines.length - 1; i >= 0; i--) {
        if (lines[i].startsWith('data:')) {
          const chunk = lines[i].slice(5).trim();
          if (chunk && chunk !== '[DONE]') {
            try { data = JSON.parse(chunk); break; } catch {}
          }
        }
      }
    } else {
      try { data = JSON.parse(rawText); } catch { data = { raw: rawText.slice(0, 4000) }; }
    }

    return Response.json(
      { ok: upstream.ok, status: upstream.status, sessionId: respSession, data },
      { status: 200, headers: cors }
    );
  } catch (err) {
    return Response.json(
      { ok: false, error: String(err?.message || err) },
      { status: 500, headers: cors }
    );
  }
}
