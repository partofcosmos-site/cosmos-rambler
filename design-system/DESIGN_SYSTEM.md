# DualPlane Studio UI Design System (Zero AI Slop)

## Core Principles
1. **Surface Discipline:** Calibrated obsidian neutrals (`#0a0c10` canvas, `#11141b` surface, `#171b24` elevated) with `1px` architectural hairlines (`rgba(255,255,255,0.07–0.11)`). Never use purple-pink SaaS gradients, glassmorphic neon glow cards, or decorative emojis.
2. **Semantic-Only Color:** Color communicates live protocol state only — Cobalt (`#3b82f6`) = Listening / S3Bidi active, Amber (`#f59e0b`) = Paused / segment committed, Emerald (`#10b981`) = Background guards & relay online, Red (`#ef4444`) = Fault.
3. **Typography & Telemetry:** `Instrument Sans` / `Inter` for UI copy with tight display tracking (`-0.015em`), `JetBrains Mono` with `font-variant-numeric: tabular-nums` for live gRPC frame counts, latencies, and wire logs.
4. **Authentic Motion & Shaders:** Use real critically damped spring physics (`Follow`) and the authentic WebGL2 GLSL ES 3.00 port of Gboard Rambler's 3D-noise + 45° diamond-lattice listening wave (`rambler-wave-gl.js`) driven by live AudioWorklet SNR.
5. **Mandatory Visual QA:** Every UI build must be rendered in a real browser over CDP, audited for zero console/WebGL errors and zero horizontal overflow, and visually inspected via screenshot before shipping.
