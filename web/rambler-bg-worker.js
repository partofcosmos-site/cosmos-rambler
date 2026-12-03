let ws = null;
let heartbeatTimer = null;
let queue = [];
const MAX_QUEUE = 1200;

function connect(url) {
  if (ws) { try { ws.close(); } catch {} }
  ws = new WebSocket(url);
  ws.binaryType = 'arraybuffer';

  ws.onopen = () => {
    self.postMessage({ type: 'ws_open' });
    while (queue.length && ws.readyState === WebSocket.OPEN) ws.send(queue.shift());
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    heartbeatTimer = setInterval(() => {
      if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: 'ping' }));
    }, 10000);
  };

  ws.onmessage = (ev) => {
    if (typeof ev.data === 'string') {
      try { self.postMessage({ type: 'ws_msg', payload: JSON.parse(ev.data) }); } catch {}
    }
  };

  ws.onclose = () => {
    if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
    self.postMessage({ type: 'ws_close' });
  };

  ws.onerror = () => self.postMessage({ type: 'ws_error' });
}

self.onmessage = (ev) => {
  const m = ev.data;
  if (!m) return;
  if (m.type === 'connect') connect(m.url);
  else if (m.type === 'json') {
    const str = JSON.stringify(m.payload);
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(str);
    else queue.push(str);
  } else if (m.type === 'pcm') {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(m.buffer);
    else if (queue.length < MAX_QUEUE) queue.push(m.buffer);
  } else if (m.type === 'close') {
    queue = [];
    if (heartbeatTimer) clearInterval(heartbeatTimer);
    if (ws) { try { ws.close(); } catch {} ws = null; }
  }
};
