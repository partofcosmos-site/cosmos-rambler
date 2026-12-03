import { RamblerClient } from '/web/rambler-sdk.js';
import { RamblerWaveRenderer } from '/design-system/rambler-wave-gl.js';

const $ = (id) => document.getElementById(id);

const canvas = $('ramblerWaveCanvas');
const wave = new RamblerWaveRenderer(canvas);
const client = new RamblerClient({ language: $('langSelect').value });

const parseDict = () =>
  $('dictInput').value
    .split('\n')
    .map((l) => l.split('=>').map((s) => s.trim()))
    .filter((p) => p.length === 2 && p[0]);

const logWire = (msg) => {
  const row = document.createElement('div');
  const ts = new Date().toTimeString().slice(0, 8);
  row.textContent = `[${ts}] ${msg}`;
  const el = $('wireLog');
  el.appendChild(row);
  while (el.children.length > 60) el.removeChild(el.firstChild);
  el.scrollTop = el.scrollHeight;
};

const refreshWordCount = () => {
  const txt = $('transcriptBody').innerText.trim();
  const words = txt ? txt.split(/\s+/).length : 0;
  $('wordCount').textContent = `${words} words · ${client.segments.length} segments`;
};

const syncUI = (state) => {
  const theme = document.documentElement.getAttribute('data-theme') || 'dark';
  wave.setMode(state, theme);

  const isIdle = state === 'IDLE';
  const isListening = state === 'LISTENING';
  const isPaused = state === 'PAUSED';

  $('btnStart').disabled = !isIdle;
  $('btnPause').disabled = !(isListening || isPaused);
  $('btnPause').textContent = isPaused ? 'Resume' : 'Pause';
  $('btnPause').classList.toggle('btn-pause-active', isPaused);
  $('btnStop').disabled = isIdle;
  $('btnDiscard').disabled = isIdle;

  $('gWorklet').classList.toggle('active', isListening || isPaused);
  $('gMediaSession').classList.toggle('active', isListening || isPaused);

  if (isListening) {
    $('stateTitle').textContent = 'Listening';
    $('stateSub').textContent = 'Streaming 224-byte Ogg/Opus frames · Tab-switch & background safe';
  } else if (isPaused) {
    $('stateTitle').textContent = 'Paused — Segment Committed';
    $('stateSub').textContent = 'Unlimited pause active · Tap Resume to stitch next segment';
  } else if (state === 'FINISHING' || state === 'PAUSING') {
    $('stateTitle').textContent = 'Finalizing';
    $('stateSub').textContent = 'Awaiting S3Bidi final transcript frame';
  } else {
    $('stateTitle').textContent = 'Standby';
    $('stateSub').textContent = 'Press Space or tap orb to stream 224-byte Ogg/Opus frames to S3Bidi';
  }
};

client.addEventListener('connection', (e) => {
  const ok = e.detail.connected;
  $('connPill').setAttribute('data-state', ok ? 'online' : 'offline');
  $('connLabel').textContent = ok ? 'Relay connected · :18805' : 'Reconnecting relay';
  $('gWorker').classList.toggle('active', ok);
  logWire(ok ? 'WS connected -> ws://127.0.0.1:18805/ws/rambler' : 'WS closed — retrying');
});

client.addEventListener('hello', (e) => {
  logWire(`HELLO ${e.detail.protocol} (${e.detail.connId})`);
});

client.addEventListener('state', (e) => {
  syncUI(e.detail.state);
  logWire(`STATE -> ${e.detail.state}`);
});

client.addEventListener('ready', (e) => {
  $('mHandshake').textContent = `${e.detail.elapsedMs} ms`;
  logWire(`S3Bidi READY seg#${e.detail.segmentIndex} (${e.detail.elapsedMs}ms)`);
});

client.addEventListener('wakelock', (e) => {
  $('gWakeLock').classList.toggle('active', e.detail.active);
});

client.addEventListener('level', (e) => {
  wave.feedLevel(e.detail.level);
  $('mSnr').textContent = e.detail.level.toFixed(2);
  $('mFrames').textContent = String(client.stats.framesOut);
});

client.addEventListener('partial', (e) => {
  const base = client.fullText ? client.fullText + ' ' : '';
  $('transcriptBody').textContent = base + e.detail.text;
  refreshWordCount();
});

client.addEventListener('segment', (e) => {
  $('transcriptBody').textContent = e.detail.fullText;
  $('mFrames').textContent = String(client.stats.s3FramesSent || client.stats.framesOut);
  $('mBytes').textContent = `${(client.stats.oggBytesOut / 1024).toFixed(1)} KB`;
  const chip = document.createElement('span');
  chip.className = 'seg-chip';
  chip.textContent = `seg#${e.detail.segmentIndex + 1} · ${e.detail.intent}`;
  $('segmentRail').appendChild(chip);
  refreshWordCount();
  logWire(`SEG#${e.detail.segmentIndex} FINAL (${e.detail.intent}): "${e.detail.text.slice(0, 48)}"`);
});

client.addEventListener('done', (e) => {
  $('transcriptBody').textContent = e.detail.fullText;
  syncUI('IDLE');
  refreshWordCount();
  logWire(`SESSION_DONE (${e.detail.segments.length} segments)`);
});

client.addEventListener('error', (e) => {
  logWire(`ERROR gRPC=${e.detail.grpcStatus ?? '?'} ${e.detail.message}`);
  $('connPill').setAttribute('data-state', 'error');
});

const startSession = async () => {
  try {
    client.dictionary = parseDict();
    $('segmentRail').textContent = '';
    await client.start({ language: $('langSelect').value });
  } catch (err) {
    logWire(`MIC/START ERR: ${err.message}`);
  }
};

$('btnStart').addEventListener('click', startSession);
$('btnPause').addEventListener('click', () => (client.state === 'PAUSED' ? client.resume() : client.pause()));
$('btnStop').addEventListener('click', () => client.stop());
$('btnDiscard').addEventListener('click', () => {
  client.discard();
  $('transcriptBody').textContent = '';
  $('segmentRail').textContent = '';
  refreshWordCount();
});
$('orbTrigger').addEventListener('click', () => {
  if (client.state === 'IDLE') startSession();
  else if (client.state === 'LISTENING') client.pause();
  else if (client.state === 'PAUSED') client.resume();
});

$('btnCopy').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('transcriptBody').innerText.trim());
  logWire('Copied transcript to clipboard');
});

$('btnArtemis').addEventListener('click', async () => {
  const text = $('transcriptBody').innerText.trim();
  if (!text) return;
  const r = await fetch('/api/local-paste', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ text }),
  });
  logWire(r.ok ? 'Sent transcript to PC Artemis Bridge (:18802)' : `Artemis paste failed (${r.status})`);
});

$('btnCopySdk').addEventListener('click', async () => {
  await navigator.clipboard.writeText($('sdkSnippet').innerText);
  $('btnCopySdk').textContent = 'Copied';
  setTimeout(() => ($('btnCopySdk').textContent = 'Copy SDK'), 1200);
});

$('themeToggle').addEventListener('click', () => {
  const cur = document.documentElement.getAttribute('data-theme') || 'dark';
  const next = cur === 'dark' ? 'light' : 'dark';
  document.documentElement.setAttribute('data-theme', next);
  wave.setMode(client.state, next);
});

document.addEventListener('keydown', (e) => {
  if (document.activeElement === $('transcriptBody') || document.activeElement === $('dictInput')) return;
  if (e.code === 'Space') { e.preventDefault(); $('orbTrigger').click(); }
  else if (e.key === 'Escape') client.discard();
});

client.connect();
syncUI('IDLE');
