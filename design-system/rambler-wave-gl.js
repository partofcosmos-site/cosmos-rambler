/**
 * Exact WebGL2 GLSL ES 3.00 port of Gboard Rambler's AGSL listening wave
 * (3D gradient noise humps + light bands + 45-deg diamond lattice driven by critically damped springs).
 */

const VERT_SRC = `#version 300 es
in vec2 aPos;
void main() { gl_Position = vec4(aPos, 0.0, 1.0); }
`;

const FRAG_SRC = `#version 300 es
precision highp float;

uniform vec2 uSize;
uniform float uDp;
uniform float uGlowLvl;
uniform float uBandsLvl;
uniform float uDotsAlpha;
uniform float uDrift;
uniform float uMorph;
uniform float uTime;
uniform float uOpened;
uniform vec3 uGlowColor;
uniform vec3 uDotColor;
uniform vec3 uSurface;

out vec4 fragColor;

const float PI = 3.14159265;
const float BAR = 51.0;
const float CELL = 3.75;
const float DOT_MAX = 0.37;
const float DOT_MIN = -0.07;
const float CORE = 0.2;
const float SILENT_SOFT = 0.2;
const float REF_R = 48.0;
const float COVER = 1.5;
const float EDGE_REST = 15.0;
const float EDGE_GAIN = 20.0;

vec2 turn(vec2 v, float a) {
  float c = cos(a);
  float s = sin(a);
  return vec2(c * v.x + s * v.y, -s * v.x + c * v.y);
}

float vhash(vec2 c) { return fract(sin(dot(c, vec2(12.9898, 78.233))) * 43758.5453); }

vec3 vnoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (3.0 - 2.0 * f);
  vec2 du = 6.0 * f * (1.0 - f);
  float a = vhash(i);
  float k1 = vhash(i + vec2(1.0, 0.0)) - a;
  float k2 = vhash(i + vec2(0.0, 1.0)) - a;
  float k3 = vhash(i + vec2(1.0, 1.0)) - a - k1 - k2;
  return vec3(a + k1 * u.x + k2 * u.y + k3 * u.x * u.y, du * vec2(k1 + k3 * u.y, k2 + k3 * u.x));
}

vec3 ghash(vec3 c) {
  return fract(sin(vec3(
    dot(c, vec3(127.1, 311.7, 74.7)),
    dot(c, vec3(269.5, 183.3, 246.1)),
    dot(c, vec3(113.5, 271.9, 124.6))
  )) * 43758.5453) * 2.0 - 1.0;
}

float corner(vec3 i, vec3 f, vec3 o) { return dot(ghash(i + o), f - o); }

float gnoise(vec3 p) {
  vec3 i = floor(p);
  vec3 f = fract(p);
  vec3 u = f * f * f * (f * (f * 6.0 - 15.0) + 10.0);
  float x00 = mix(corner(i, f, vec3(0.0, 0.0, 0.0)), corner(i, f, vec3(1.0, 0.0, 0.0)), u.x);
  float x10 = mix(corner(i, f, vec3(0.0, 1.0, 0.0)), corner(i, f, vec3(1.0, 1.0, 0.0)), u.x);
  float x01 = mix(corner(i, f, vec3(0.0, 0.0, 1.0)), corner(i, f, vec3(1.0, 0.0, 1.0)), u.x);
  float x11 = mix(corner(i, f, vec3(0.0, 1.0, 1.0)), corner(i, f, vec3(1.0, 1.0, 1.0)), u.x);
  return 1.6 * mix(mix(x00, x10, u.y), mix(x01, x11, u.y), u.z);
}

float glowNoise(vec2 q) { return clamp(0.5 + 0.5 * gnoise(vec3(q / BAR, uMorph) * 0.27), 0.0, 1.0); }

float glowAlpha(float u, vec2 q, vec2 hq) {
  float e = EDGE_REST + EDGE_GAIN * uGlowLvl + (glowNoise(hq) - 0.5) * (13.0 + 25.0 * uGlowLvl);
  float x = (e - u) / (6.0 * mix(SILENT_SOFT, 1.0, uGlowLvl));
  return 1.0 / (1.0 + exp(-x / (0.5 * (1.0 + 2.0 * glowNoise(q)))));
}

vec4 band(float u, float f, vec3 inner, vec3 outer) {
  float t = clamp((f + 1.0 - u) / (f + 1.0), 0.0, 1.0);
  float m = t * t * (3.0 - 2.0 * t);
  float b = 0.5 * f * clamp(1.0 - u / f, 0.0, 1.0);
  float sdf = -min(u, f - u);
  float k = m * (1.0 - smoothstep(-1.0 - b, 1.0 + b, sdf)) * (1.0 - smoothstep(-1.0, 1.0, sdf));
  return vec4(mix(outer, inner, m) * k, k);
}

vec3 lighten(vec3 d, vec4 s) { return s.rgb + d - min(s.rgb, d * s.a); }

vec3 field(vec2 c) {
  vec2 b = c / 35.0;
  return vnoise(turn(b, PI * sin(uTime * 0.1)) + uTime * vec2(0.6, 0.9) + vec2(37.2, 11.7));
}

vec2 neighbour(int k) {
  if (k == 1) return vec2(1.0, 0.0);
  if (k == 2) return vec2(-1.0, 0.0);
  if (k == 3) return vec2(0.0, 1.0);
  if (k == 4) return vec2(0.0, -1.0);
  return vec2(0.0);
}

float diamonds(vec2 p, vec2 c) {
  vec2 d = p - c;
  vec2 g = 0.70710678 * vec2(d.x - d.y, d.x + d.y) / (CELL * uDp);
  vec2 i = floor(g);
  vec2 f = fract(g);
  float cover = 0.0;
  for (int k = 0; k < 5; k++) {
    vec2 o = neighbour(k);
    vec3 n = field((i + o + 0.5) * CELL);
    vec2 push = turn(2.0 * n.yz, 2.0 * PI * (n.x + 0.2 * uTime) * -1.79);
    push /= 1.0 + (abs(push.x) + abs(push.y)) / 0.35;
    vec2 rel = f - (0.5 + o + push * 2.0);
    cover = max(cover, step(max(abs(rel.x), abs(rel.y)), mix(DOT_MIN, DOT_MAX, n.x)));
  }
  return cover;
}

void main() {
  vec2 p = vec2(gl_FragCoord.x, uSize.y - gl_FragCoord.y);
  vec2 c = uSize * 0.5;
  float R = min(uSize.x, uSize.y) * 0.5 / uDp;
  vec2 q = (p - c) / uDp * (REF_R / R);
  float u = length(q) / COVER;

  float rw = 25.0;
  float tw = atan(q.y, q.x) + uDrift * BAR / rw;
  vec2 hq = rw * vec2(cos(tw), sin(tw));

  float reveal = 1.0 / (1.0 + exp(6.0 * (u - 2.0 * BAR / 3.0) / BAR));
  float open = 1.0 / (1.0 + exp(6.0 * (u - 2.0 * REF_R * uOpened - BAR / 3.0) / BAR));
  float shown = min(reveal, open);

  float a = glowAlpha(u, q + vec2(-uDrift * BAR, 0.0), hq) * shown;
  float e0 = EDGE_REST + EDGE_GAIN * uGlowLvl;
  float pale = 0.6 * smoothstep(0.35 * e0, e0, u) * (1.0 - uGlowLvl);
  vec3 tone = mix(uGlowColor, mix(uGlowColor, vec3(1.0), 0.35), pale);
  vec3 col = mix(uSurface, tone, a);

  float f = min(BAR / 3.0 * (1.0 + uBandsLvl), 0.9 * e0) * uDp;
  col = lighten(col, band(u * uDp, f, uGlowColor, uGlowColor) * (0.9 * shown));
  col = lighten(col, band(u * uDp, 0.5 * f, vec3(1.0), uGlowColor) * (CORE * shown));

  float area = max(0.0, 1.0 - u / BAR) * smoothstep(-1.32 * BAR, 0.0, -min(u, BAR - u));
  float dots = clamp(uDotsAlpha * area * diamonds(p, c) * a, 0.0, 1.0);
  fragColor = vec4(mix(col, uDotColor, dots), 1.0);
}
`;

class CriticallyDampedSpring {
  constructor(initial = 0, riseMs = 160) {
    this.value = initial;
    this.vel = 0;
    this.target = initial;
    this.riseMs = riseMs;
  }
  step(dtMs) {
    const dt = Math.min(dtMs, 50) / 1000;
    const omega = 3.89 / Math.max(0.02, this.riseMs / 1000);
    const x = this.value - this.target;
    const e = Math.exp(-omega * dt);
    const nextX = (x + (this.vel + omega * x) * dt) * e;
    const nextV = (this.vel - (this.vel + omega * x) * omega * dt) * e;
    this.value = this.target + nextX;
    this.vel = nextV;
  }
}

export class RamblerWaveRenderer {
  constructor(canvas) {
    this.canvas = canvas;
    this.gl = canvas.getContext('webgl2', { alpha: false, antialias: true, powerPreference: 'high-performance' });
    this.glow = new CriticallyDampedSpring(0.18, 160);
    this.bands = new CriticallyDampedSpring(0.12, 160);
    this.dots = new CriticallyDampedSpring(0.35, 160);
    this.opened = new CriticallyDampedSpring(0.55, 266);
    this.drift = 0;
    this.morph = 0;
    this.t0 = performance.now();
    this.last = this.t0;
    this.mode = 'IDLE';
    this.palette = {
      surface: [0.067, 0.078, 0.106],
      glow: [0.231, 0.510, 0.965],
      dot: [0.85, 0.93, 1.0],
    };
    if (this.gl) this._initGL();
    this._loop = this._loop.bind(this);
    requestAnimationFrame(this._loop);
  }

  _initGL() {
    const gl = this.gl;
    const compile = (type, src) => {
      const s = gl.createShader(type);
      gl.shaderSource(s, src);
      gl.compileShader(s);
      if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
      return s;
    };
    const prog = gl.createProgram();
    gl.attachShader(prog, compile(gl.VERTEX_SHADER, VERT_SRC));
    gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, FRAG_SRC));
    gl.linkProgram(prog);
    this.prog = prog;
    gl.useProgram(prog);

    const buf = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
    const loc = gl.getAttribLocation(prog, 'aPos');
    gl.enableVertexAttribArray(loc);
    gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

    this.u = {};
    for (const name of ['uSize', 'uDp', 'uGlowLvl', 'uBandsLvl', 'uDotsAlpha', 'uDrift', 'uMorph', 'uTime', 'uOpened', 'uGlowColor', 'uDotColor', 'uSurface']) {
      this.u[name] = gl.getUniformLocation(prog, name);
    }
  }

  setMode(mode, theme = 'dark') {
    this.mode = mode;
    const isLight = theme === 'light';
    const surf = isLight ? [0.94, 0.95, 0.96] : [0.067, 0.078, 0.106];
    if (mode === 'PAUSED') {
      this.palette = { surface: surf, glow: [0.961, 0.620, 0.043], dot: [1.0, 0.93, 0.78] };
      this.opened.target = 0.78;
      this.glow.target = 0.28;
      this.bands.target = 0.16;
      this.dots.target = 0.25;
    } else if (mode === 'LISTENING') {
      this.palette = { surface: surf, glow: isLight ? [0.043, 0.341, 0.816] : [0.231, 0.510, 0.965], dot: isLight ? [0.98, 0.99, 1.0] : [0.85, 0.93, 1.0] };
      this.opened.target = 1.0;
    } else if (mode === 'FINISHING') {
      this.opened.target = 0.86;
      this.glow.target = 0.14;
      this.bands.target = 0.05;
      this.dots.target = 0.0;
    } else {
      this.palette = { surface: surf, glow: isLight ? [0.043, 0.341, 0.816] : [0.231, 0.510, 0.965], dot: [0.85, 0.93, 1.0] };
      this.opened.target = 0.58;
      this.glow.target = 0.18;
      this.bands.target = 0.10;
      this.dots.target = 0.32;
    }
  }

  feedLevel(level) {
    if (this.mode !== 'LISTENING') return;
    const gated = level < 0.35 ? 0 : Math.min(1, level);
    this.glow.target = Math.max(0.18, gated);
    this.bands.target = Math.max(0.1, gated);
    this.dots.target = gated > 0 ? 1.45 : 0.35;
  }

  _loop(now) {
    const dt = Math.max(0, now - this.last);
    this.last = now;
    this.glow.step(dt);
    this.bands.step(dt);
    this.dots.step(dt);
    this.opened.step(dt);
    const dtSec = dt / 1000;
    this.drift -= 0.21 * dtSec;
    this.morph += 0.95 * (1 + 9 * this.glow.value) * dtSec;

    if (this.gl && this.prog) {
      const gl = this.gl;
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const w = Math.max(1, Math.floor(this.canvas.clientWidth * dpr));
      const h = Math.max(1, Math.floor(this.canvas.clientHeight * dpr));
      if (this.canvas.width !== w || this.canvas.height !== h) {
        this.canvas.width = w;
        this.canvas.height = h;
      }
      gl.viewport(0, 0, w, h);
      gl.useProgram(this.prog);
      gl.uniform2f(this.u.uSize, w, h);
      gl.uniform1f(this.u.uDp, dpr);
      gl.uniform1f(this.u.uGlowLvl, this.glow.value);
      gl.uniform1f(this.u.uBandsLvl, this.bands.value);
      gl.uniform1f(this.u.uDotsAlpha, this.dots.value);
      gl.uniform1f(this.u.uDrift, this.drift);
      gl.uniform1f(this.u.uMorph, this.morph);
      gl.uniform1f(this.u.uTime, (now - this.t0) / 1000);
      gl.uniform1f(this.u.uOpened, this.opened.value);
      gl.uniform3fv(this.u.uGlowColor, this.palette.glow);
      gl.uniform3fv(this.u.uDotColor, this.palette.dot);
      gl.uniform3fv(this.u.uSurface, this.palette.surface);
      gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
    }
    requestAnimationFrame(this._loop);
  }
}
