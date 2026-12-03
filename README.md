# Cosmos Rambler Web Protocol

Cosmos Rambler is a web voice protocol, browser SDK, and drop-in floating AI widget. It brings low-latency speech dictation, native personal dictionary biasing, in-place voice editing, and live AI + MCP chat into any website.

## Why This Exists

Most web dictation widgets either rely on choppy browser `SpeechRecognition` or force you to pay for expensive server-side transcription APIs. I wanted something fast, open, and usable on both desktop and mobile browsers without locking users into one vendor or leaking personal data across accounts.

## How the Protocol Works

The browser captures 16 kHz mono audio inside an `AudioWorklet` thread so background tabs do not throttle capture. Audio frames are muxed into RFC 7845 Ogg/Opus pages in pure JavaScript using WebCodecs, then streamed over a dedicated Web Worker WebSocket to a lightweight relay. You can run the relay on Node 24, Deno Deploy, Docker, or Cloudflare Workers AI with automatic multi-tier failover.

## What Is Included

- **`server/pb.mjs` & `server/s3_client.mjs`**: Clean-room S3Bidi HTTP/2 gRPC client and protobuf codec supporting `S3Request[1203]` biasing phrases, style preferences, in-place voice editing (`surrounding_text`), and dual-stream live partials.
- **`server/relay_server.mjs`, `server/deno_edge_relay.ts`, `server/cf_worker_rambler.mjs`, `Dockerfile`**: Multi-runtime WebSocket-to-gRPC / edge STT relays with origin allowlists, rate limiting, and segment-stitching Pause/Resume.
- **`server/cf_pages_mcp_proxy.js`**: SSRF-safe Streamable HTTP MCP proxy for browser-side MCP tool discovery and execution.
- **`web/ogg-opus-muxer.js`, `web/rambler-worklet.js`, `web/rambler-bg-worker.js`, `web/rambler-sdk.js`**: Zero-dependency browser capture, RFC 7845 Ogg/Opus muxing, ring-buffered Web Worker WebSocket, WakeLock, and MediaSession controls.
- **`web/rambler-widget.js` & `design-system/`**: Shadow DOM isolated floating widget with a WebGL2 listening orb, Hold-to-Talk, Tap-to-Toggle, `Alt+R` shortcut, Android `visualViewport` keyboard docking, built-in Gemini 4 / browser-tab mirror AI drawer, Auto-Send vs. Review-First toggle, and per-account `localStorage` dictionary & MCP isolation.

## Quick Start

### 1. Run the Local Node 24 Relay

```bash
ALLOWED_ORIGINS="http://localhost:3000,https://your-site.example.com" \
PUBLIC_MODE=1 \
node server/relay_server.mjs
```

### 2. Embed the Floating Widget on Any Website

Host the files in `web/` and `design-system/` on your origin, then add one script tag:

```html
<script type="module"
  src="/cosmos-rambler/rambler-widget.js"
  data-ws="wss://your-rambler-relay.example.com/ws/rambler"
  data-lang="en-IN"></script>
```

## Privacy & Isolation

- Zero hardcoded personal names, emails, or API keys.
- Personal dictionaries, dictation history, and connected MCP endpoints are isolated per signed-in account in `localStorage`.
- `PUBLIC_MODE=1` disables local desktop bridge hooks in cloud deployments.

## License

MIT
