# Cosmos Rambler

A browser speech dictation SDK, Ogg/Opus WebCodecs muxer, and drop-in floating voice widget.

## Why I built it
Browser `SpeechRecognition` is inconsistent across mobile and desktop, and hosted transcription APIs add up fast. I wanted a lightweight way to stream 16 kHz Opus audio from any web page to my own relay, with custom vocabulary biasing and in-place voice editing.

## How it works
The page records 16 kHz mono audio inside an `AudioWorklet` so background tabs don't throttle it, muxes the frames into RFC 7845 Ogg/Opus pages in JavaScript using WebCodecs, and streams them over a Web Worker WebSocket to a relay (Node 24, Deno Deploy, Docker, or Cloudflare Workers).

## Files
- `server/pb.mjs`, `server/s3_client.mjs`: S3Bidi HTTP/2 gRPC client and protobuf helpers with biasing phrases, style hints, and surrounding-text context.
- `server/relay_server.mjs`, `server/deno_edge_relay.ts`, `server/cf_worker_rambler.mjs`, `Dockerfile`: WebSocket relays with origin allowlists, rate limits, and pause/resume stitching.
- `server/cf_pages_mcp_proxy.js`: Streamable HTTP MCP proxy with SSRF checks.
- `web/ogg-opus-muxer.js`, `web/rambler-worklet.js`, `web/rambler-bg-worker.js`, `web/rambler-sdk.js`: Browser audio capture, Ogg/Opus muxer, WebSocket worker, WakeLock, and MediaSession helpers.
- `web/rambler-widget.js`, `design-system/`: Shadow DOM floating widget with WebGL2 orb, Hold-to-Talk, Tap-to-Toggle, `Alt+R` shortcut, and Android `visualViewport` keyboard docking.

## Quick start

Run the Node 24 relay locally:
```bash
ALLOWED_ORIGINS="http://localhost:3000,https://your-site.example.com" \
PUBLIC_MODE=1 \
node server/relay_server.mjs
```

Embed the widget:
```html
<script type="module"
  src="/cosmos-rambler/rambler-widget.js"
  data-ws="wss://your-rambler-relay.example.com/ws/rambler"
  data-lang="en-IN"></script>
```

## Privacy
No hardcoded names, emails, or API keys. Custom dictionaries and connected endpoints are stored per account in `localStorage`. Setting `PUBLIC_MODE=1` disables local desktop bridge hooks.

## License
MIT
