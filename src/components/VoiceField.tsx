import { useEffect, useRef } from "react";
import type { MutableRefObject } from "react";
import type { VoiceState } from "../types";

interface Vec3 {
  x: number;
  y: number;
  z: number;
}

interface Edge {
  a: number;
  b: number;
}

interface OuterDot {
  angle: number;
  bandOffset: number; // radial multiplier relative to sphere radius
  size: number;
  alpha: number;
  phase: number;
  speed: number;
  bin: number;
  layer: number; // 0 = inner mist, 1 = mid veil, 2 = outer scatter
}

interface VoiceFieldProps {
  state: VoiceState;
  muted: boolean;
  isFullscreen?: boolean;
  inputLevelRef: MutableRefObject<number>;
  outputLevelRef: MutableRefObject<number>;
  outputAnalyserRef: MutableRefObject<AnalyserNode | null>;
  onActivate: () => void;
}

/**
 * Generates a clean unit geodesic sphere by subdividing an icosahedron
 * and deduplicating edges for crisp 60fps wireframe rendering.
 */
function buildGeodesicSphere(subdivisions: number): {
  vertices: Vec3[];
  edges: Edge[];
} {
  const phi = (1 + Math.sqrt(5)) / 2;
  const rawVerts: Vec3[] = [
    { x: -1, y: phi, z: 0 },
    { x: 1, y: phi, z: 0 },
    { x: -1, y: -phi, z: 0 },
    { x: 1, y: -phi, z: 0 },
    { x: 0, y: -1, z: phi },
    { x: 0, y: 1, z: phi },
    { x: 0, y: -1, z: -phi },
    { x: 0, y: 1, z: -phi },
    { x: phi, y: 0, z: -1 },
    { x: phi, y: 0, z: 1 },
    { x: -phi, y: 0, z: -1 },
    { x: -phi, y: 0, z: 1 },
  ];

  const normalize = (v: Vec3): Vec3 => {
    const len = Math.hypot(v.x, v.y, v.z) || 1;
    return { x: v.x / len, y: v.y / len, z: v.z / len };
  };

  const vertices: Vec3[] = rawVerts.map(normalize);
  const midpointCache = new Map<string, number>();

  const getMidpoint = (i1: number, i2: number): number => {
    const key = i1 < i2 ? `${i1}_${i2}` : `${i2}_${i1}`;
    const existing = midpointCache.get(key);
    if (existing !== undefined) return existing;
    const v1 = vertices[i1];
    const v2 = vertices[i2];
    const idx = vertices.length;
    vertices.push(
      normalize({
        x: (v1.x + v2.x) * 0.5,
        y: (v1.y + v2.y) * 0.5,
        z: (v1.z + v2.z) * 0.5,
      })
    );
    midpointCache.set(key, idx);
    return idx;
  };

  let faces: Array<[number, number, number]> = [
    [0, 11, 5],
    [0, 5, 1],
    [0, 1, 7],
    [0, 7, 10],
    [0, 10, 11],
    [1, 5, 9],
    [5, 11, 4],
    [11, 10, 2],
    [10, 7, 6],
    [7, 1, 8],
    [3, 9, 4],
    [3, 4, 2],
    [3, 2, 6],
    [3, 6, 8],
    [3, 8, 9],
    [4, 9, 5],
    [2, 4, 11],
    [6, 2, 10],
    [8, 6, 7],
    [9, 8, 1],
  ];

  for (let s = 0; s < subdivisions; s++) {
    const next: Array<[number, number, number]> = [];
    for (const [a, b, c] of faces) {
      const ab = getMidpoint(a, b);
      const bc = getMidpoint(b, c);
      const ca = getMidpoint(c, a);
      next.push([a, ab, ca], [b, bc, ab], [c, ca, bc], [ab, bc, ca]);
    }
    faces = next;
  }

  const edgeSet = new Set<string>();
  const edges: Edge[] = [];
  const addEdge = (i1: number, i2: number) => {
    const key = i1 < i2 ? `${i1}_${i2}` : `${i2}_${i1}`;
    if (!edgeSet.has(key)) {
      edgeSet.add(key);
      edges.push({ a: i1, b: i2 });
    }
  };

  for (const [a, b, c] of faces) {
    addEdge(a, b);
    addEdge(b, c);
    addEdge(c, a);
  }

  return { vertices, edges };
}

function seeded(n: number): number {
  const x = Math.sin(n * 127.1 + 311.7) * 43758.5453123;
  return x - Math.floor(x);
}

function buildOuterDots(count: number): OuterDot[] {
  const dots: OuterDot[] = [];
  for (let i = 0; i < count; i++) {
    const r1 = seeded(i * 3 + 1);
    const r2 = seeded(i * 3 + 2);
    const r3 = seeded(i * 3 + 3);
    const r4 = seeded(i * 3 + 4);
    const layer = i % 10 < 5 ? 0 : i % 10 < 8 ? 1 : 2;
    const baseBand =
      layer === 0
        ? 1.44 + r1 * 0.14
        : layer === 1
        ? 1.56 + r1 * 0.16
        : 1.68 + r1 * 0.18;
    dots.push({
      angle: r2 * Math.PI * 2,
      bandOffset: baseBand,
      size: layer === 2 ? 0.8 + r3 * 1.2 : 0.7 + r3 * 0.95,
      alpha: layer === 2 ? 0.24 + r4 * 0.44 : 0.18 + r4 * 0.4,
      phase: r4 * Math.PI * 2,
      speed: 0.45 + r3 * 1.05,
      bin: i % 44,
      layer,
    });
  }
  return dots;
}

const GEODESIC = buildGeodesicSphere(2);
const OUTER_DOTS = buildOuterDots(620);

type RGB = [number, number, number];

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgb(c1: RGB, c2: RGB, t: number): RGB {
  return [
    Math.round(lerp(c1[0], c2[0], t)),
    Math.round(lerp(c1[1], c2[1], t)),
    Math.round(lerp(c1[2], c2[2], t)),
  ];
}

function rgba(c: RGB, a: number): string {
  return `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${Math.max(0, Math.min(1, a)).toFixed(3)})`;
}

// Listening / idle palette: calm cool cyan-blue
const BLUE_CORE: RGB = [72, 192, 224];
const BLUE_MID: RGB = [42, 146, 196];
const BLUE_DEEP: RGB = [18, 74, 114];
const BLUE_BRIGHT: RGB = [208, 242, 252];

// Speaking palette: muted, subdued dull red
const RED_CORE: RGB = [176, 84, 82];
const RED_MID: RGB = [142, 62, 62];
const RED_DEEP: RGB = [82, 34, 38];
const RED_BRIGHT: RGB = [224, 178, 174];

// Muted palette: calm desaturated slate-grey
const MUTED_CORE: RGB = [98, 118, 140];

export function VoiceField({
  state,
  muted,
  isFullscreen = false,
  inputLevelRef,
  outputLevelRef,
  outputAnalyserRef,
  onActivate,
}: VoiceFieldProps) {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef(state);
  const mutedRef = useRef(muted);

  useEffect(() => {
    stateRef.current = state;
  }, [state]);

  useEffect(() => {
    mutedRef.current = muted;
  }, [muted]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext("2d");
    if (!ctx) return;

    const prefersReducedMotion = window.matchMedia(
      "(prefers-reduced-motion: reduce)"
    ).matches;

    let rafId = 0;
    let phase = 0;
    let rotY = 0;
    let rotX = 0.25;
    let ringRot = 0;
    let smoothedEnergy = 0;
    let smoothedLow = 0;
    let redMix = 0;
    let muteMix = 0;
    let freqData = new Uint8Array(128);
    let logicalW = 0;
    let logicalH = 0;
    let activeDpr = 1;

    const syncCanvasSize = () => {
      const rect = canvas.getBoundingClientRect();
      const w = Math.max(220, Math.round(rect.width));
      const h = Math.max(220, Math.round(rect.height));
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (
        canvas.width !== targetW ||
        canvas.height !== targetH ||
        logicalW !== w ||
        logicalH !== h ||
        activeDpr !== dpr
      ) {
        canvas.width = targetW;
        canvas.height = targetH;
        logicalW = w;
        logicalH = h;
        activeDpr = dpr;
      }
    };

    syncCanvasSize();
    const ro = new ResizeObserver(syncCanvasSize);
    ro.observe(canvas);

    const render = () => {
      syncCanvasSize();
      const w = logicalW;
      const h = logicalH;
      const minDim = Math.min(w, h);
      const cx = w * 0.5;
      const cy = h * 0.5;

      // Hard circular safety radius so waves/glow/dots never clip to a square edge.
      const maxOuterR = minDim * 0.48;

      // Clear the entire backing store in identity device pixels (eliminates stale red edges).
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(activeDpr, 0, 0, activeDpr, 0, 0);

      const currentState = stateRef.current;
      const isMuted = mutedRef.current;
      const isSpeaking = currentState === "speaking";
      const isListening = currentState === "listening" && !isMuted;
      const isConnecting = currentState === "connecting";
      const isError = currentState === "error";

      const targetRed = isSpeaking || isError ? 1 : 0;
      redMix += (targetRed - redMix) * 0.08;

      const targetMute = currentState === "listening" && isMuted ? 1 : 0;
      muteMix += (targetMute - muteMix) * 0.09;

      const coreC = lerpRgb(
        lerpRgb(BLUE_CORE, RED_CORE, redMix),
        MUTED_CORE,
        muteMix * 0.78
      );
      const midC = lerpRgb(
        lerpRgb(BLUE_MID, RED_MID, redMix),
        MUTED_CORE,
        muteMix * 0.85
      );
      const deepC = lerpRgb(
        lerpRgb(BLUE_DEEP, RED_DEEP, redMix),
        [34, 44, 58],
        muteMix * 0.78
      );
      const brightC = lerpRgb(
        lerpRgb(BLUE_BRIGHT, RED_BRIGHT, redMix),
        [176, 188, 202],
        muteMix * 0.65
      );

      let rawEnergy = 0;
      let rawLow = 0;
      let spectrum: Uint8Array | null = null;

      if (isSpeaking && outputAnalyserRef.current) {
        const analyser = outputAnalyserRef.current;
        if (freqData.length !== analyser.frequencyBinCount) {
          freqData = new Uint8Array(analyser.frequencyBinCount);
        }
        analyser.getByteFrequencyData(freqData);
        let sum = 0;
        let lowSum = 0;
        const bins = Math.min(56, freqData.length);
        const lowBins = Math.min(12, freqData.length);
        for (let i = 0; i < bins; i++) {
          sum += freqData[i];
          if (i < lowBins) lowSum += freqData[i];
        }
        rawEnergy = Math.min(1, (sum / (bins * 255)) * 2.1);
        rawLow = Math.min(1, (lowSum / (lowBins * 255)) * 1.85);
        outputLevelRef.current = rawEnergy;
        spectrum = freqData;
      } else if (isListening) {
        rawEnergy = inputLevelRef.current;
        rawLow = rawEnergy * 0.85;
      } else if (isConnecting) {
        rawEnergy = 0.22 + Math.sin(phase * 2.2) * 0.1;
        rawLow = 0.15;
      }

      smoothedEnergy = smoothedEnergy * 0.76 + rawEnergy * 0.24;
      smoothedLow = smoothedLow * 0.8 + rawLow * 0.2;

      const dt = prefersReducedMotion
        ? 0.002
        : isSpeaking
        ? 0.042 + smoothedEnergy * 0.052
        : isListening
        ? 0.024 + smoothedEnergy * 0.03
        : isConnecting
        ? 0.038
        : 0.012;

      phase += dt;
      rotY += prefersReducedMotion
        ? 0.0005
        : isSpeaking
        ? 0.0065 + smoothedEnergy * 0.006
        : isConnecting
        ? 0.0085
        : currentState === "listening" && isMuted
        ? 0.0008
        : 0.0028;
      rotX = 0.22 + Math.sin(phase * 0.25) * 0.08;
      ringRot += prefersReducedMotion
        ? 0
        : isSpeaking
        ? 0.0026 + smoothedEnergy * 0.0028
        : isConnecting
        ? 0.006
        : 0.0011;

      // Larger, dominant talking geodesic globe cleanly proportioned inside the circular HUD frame.
      const sphereR =
        minDim *
        0.232 *
        (1 +
          smoothedLow * 0.034 +
          (prefersReducedMotion ? 0 : Math.sin(phase * 0.7) * 0.005));

      // 1. Soft circular atmospheric core glow strictly contained inside maxOuterR.
      const bgGlowR = Math.min(maxOuterR, sphereR * 2.02);
      const bgGlow = ctx.createRadialGradient(
        cx,
        cy,
        sphereR * 0.3,
        cx,
        cy,
        bgGlowR
      );
      const glowStrength = isSpeaking
        ? 0.24 + smoothedEnergy * 0.16
        : isListening
        ? 0.19 + smoothedEnergy * 0.12
        : isConnecting
        ? 0.18
        : 0.12;
      bgGlow.addColorStop(0, rgba(coreC, glowStrength));
      bgGlow.addColorStop(0.55, rgba(deepC, glowStrength * 0.55));
      bgGlow.addColorStop(1, rgba(deepC, 0));
      ctx.fillStyle = bgGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, bgGlowR, 0, Math.PI * 2);
      ctx.fill();

      // 2. Smooth organic wave veils (clamped inside maxOuterR * 0.88 so edges stay perfectly round).
      const veilMaxR = maxOuterR * 0.88;
      const veilCount = 5;
      const veilSegs = 128;
      for (let v = 0; v < veilCount; v++) {
        const vt = v / (veilCount - 1);
        const veilBaseR = sphereR * (1.42 + vt * 0.2);
        const ampScale = isSpeaking
          ? 0.055 + smoothedEnergy * 0.11
          : isListening
          ? 0.038 + smoothedEnergy * 0.075
          : isConnecting
          ? 0.05
          : 0.028;

        ctx.beginPath();
        for (let i = 0; i <= veilSegs; i++) {
          const angle = (i / veilSegs) * Math.PI * 2;
          let binBoost = 0.45;
          if (isSpeaking && spectrum) {
            const sym = Math.abs(Math.sin(angle * 2 + v * 0.4));
            const bin = Math.min(spectrum.length - 1, Math.floor(sym * 36) + v * 2);
            binBoost = 0.35 + (spectrum[bin] / 255) * 1.1;
          } else if (isListening) {
            binBoost = 0.45 + smoothedEnergy * 0.9;
          }

          const w1 = Math.sin(
            angle * (4 + (v % 2)) + phase * (0.9 + v * 0.12) + v * 1.3
          );
          const w2 =
            Math.cos(angle * (6 + v) - phase * (0.75 + v * 0.09) + v * 0.8) *
            0.48;
          const w3 = Math.sin(angle * 3 - phase * 0.55 + v * 2.1) * 0.32;
          const disp = (w1 + w2 + w3) * sphereR * ampScale * binBoost;
          const r = Math.min(veilMaxR, veilBaseR + disp);
          const x = cx + Math.cos(angle) * r;
          const y = cy + Math.sin(angle) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();

        ctx.fillStyle = rgba(
          deepC,
          (isSpeaking ? 0.055 + smoothedEnergy * 0.035 : 0.042) * (1 - vt * 0.45)
        );
        ctx.fill();
        ctx.strokeStyle = rgba(
          v === 0 || v === veilCount - 1 ? coreC : midC,
          (isSpeaking
            ? 0.24 + smoothedEnergy * 0.22
            : isListening
            ? 0.17 + smoothedEnergy * 0.13
            : 0.14) *
            (1 - vt * 0.28)
        );
        ctx.lineWidth = v === veilCount - 1 ? 1.2 : 0.95;
        ctx.stroke();
      }

      // 3. Outer reverberating dots with soft circular fade before maxOuterR.
      const dotBaseFreqMult = isSpeaking ? 1 : isListening ? 0.42 : 0.1;
      const dotFadeStart = maxOuterR * 0.82;
      const dotHardMax = maxOuterR * 0.975;

      for (let i = 0; i < OUTER_DOTS.length; i++) {
        const d = OUTER_DOTS[i];
        const a =
          d.angle + ringRot * (d.layer === 2 ? -0.35 : d.layer === 1 ? 0.25 : 0.48);

        let binVal = 0;
        if (isSpeaking && spectrum) {
          binVal = spectrum[d.bin] / 255;
        } else if (isListening) {
          binVal = smoothedEnergy * (0.45 + 0.55 * Math.sin(d.phase + phase * 1.4));
        }

        const idleDrift = prefersReducedMotion
          ? 0
          : Math.sin(phase * d.speed + d.phase) * 0.02;
        const reverb = prefersReducedMotion
          ? 0
          : (binVal * 0.18 + smoothedEnergy * 0.12) *
            dotBaseFreqMult *
            (d.layer === 2 ? 1.2 : d.layer === 1 ? 0.85 : 0.6);
        const organicWave = prefersReducedMotion
          ? 0
          : Math.sin(a * 4 + phase * 0.9 + d.layer) *
            (0.028 + smoothedEnergy * 0.035);

        const rawR = sphereR * (d.bandOffset + idleDrift + organicWave + reverb);
        if (rawR > dotHardMax) continue;

        const edgeFade =
          rawR > dotFadeStart
            ? Math.max(0, 1 - (rawR - dotFadeStart) / (dotHardMax - dotFadeStart))
            : 1;

        const x = cx + Math.cos(a) * rawR;
        const y = cy + Math.sin(a) * rawR;

        const dotAlpha =
          Math.min(
            0.94,
            d.alpha *
              (isSpeaking
                ? 0.72 + binVal * 1.1 + smoothedEnergy * 0.45
                : isListening
                ? 0.58 + smoothedEnergy * 0.55
                : currentState === "listening" && isMuted
                ? 0.3
                : 0.44)
          ) * edgeFade;

        if (dotAlpha <= 0.01) continue;

        const dotR =
          d.size *
          (1 +
            binVal * 0.75 * dotBaseFreqMult +
            smoothedEnergy * 0.2 * dotBaseFreqMult);

        ctx.fillStyle =
          d.layer === 2 && binVal > 0.35 && isSpeaking
            ? rgba(brightC, dotAlpha)
            : rgba(d.layer === 0 ? midC : coreC, dotAlpha);
        ctx.beginPath();
        ctx.arc(x, y, dotR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4. Segmented radial meter ring closely framing the geodesic globe.
      const segCount = 44;
      const segInnerR = sphereR * 1.19;
      const segOuterBase = sphereR * 1.36;
      const gap = 0.026;
      const span = (Math.PI * 2) / segCount;

      for (let i = 0; i < segCount; i++) {
        const a0 = i * span + gap * 0.5 + ringRot;
        const a1 = (i + 1) * span - gap * 0.5 + ringRot;
        let segEnergy = 0.16 + 0.12 * Math.sin(i * 0.65 + phase * 0.9);
        if (isSpeaking && spectrum) {
          const sym = Math.abs(Math.sin((i / segCount) * Math.PI * 2));
          const bin = Math.min(spectrum.length - 1, Math.floor(sym * 36));
          segEnergy = 0.22 + (spectrum[bin] / 255) * 0.82;
        } else if (isListening) {
          segEnergy =
            0.18 +
            smoothedEnergy * (0.38 + 0.42 * Math.sin(i * 0.8 - phase * 1.4));
        }

        const segOuterR =
          segOuterBase + segEnergy * (sphereR * (isSpeaking ? 0.095 : 0.045));
        ctx.beginPath();
        ctx.arc(cx, cy, segOuterR, a0, a1);
        ctx.arc(cx, cy, segInnerR, a1, a0, true);
        ctx.closePath();

        ctx.fillStyle = rgba(
          segEnergy > 0.62 ? coreC : deepC,
          Math.min(0.68, 0.22 + segEnergy * 0.42)
        );
        ctx.fill();
        ctx.strokeStyle = rgba(midC, 0.18 + segEnergy * 0.16);
        ctx.lineWidth = 0.6;
        ctx.stroke();
      }

      // 5. Crisp luminous rim halo hugging the geodesic sphere (pure radial gradient, zero ctx.filter bugs).
      const rimGlowR = sphereR * 1.18;
      const rimGrad = ctx.createRadialGradient(
        cx,
        cy,
        sphereR * 0.92,
        cx,
        cy,
        rimGlowR
      );
      rimGrad.addColorStop(
        0,
        rgba(coreC, isSpeaking ? 0.64 + smoothedEnergy * 0.2 : 0.56)
      );
      rimGrad.addColorStop(0.45, rgba(coreC, isSpeaking ? 0.22 : 0.16));
      rimGrad.addColorStop(1, rgba(coreC, 0));
      ctx.fillStyle = rimGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, rimGlowR, 0, Math.PI * 2);
      ctx.fill();

      // Dark obsidian inner backing so the front wireframe reads razor-sharp.
      const sphereBg = ctx.createRadialGradient(
        cx - sphereR * 0.22,
        cy - sphereR * 0.24,
        sphereR * 0.08,
        cx,
        cy,
        sphereR
      );
      sphereBg.addColorStop(0, rgba(deepC, 0.38));
      sphereBg.addColorStop(0.72, "rgba(4, 10, 16, 0.88)");
      sphereBg.addColorStop(1, "rgba(2, 6, 10, 0.96)");
      ctx.fillStyle = sphereBg;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.fill();

      // 6. 3D rotating triangulated geodesic wireframe sphere.
      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      const projected: Array<{ x: number; y: number; z: number }> = new Array(
        GEODESIC.vertices.length
      );
      const meshR = sphereR * 0.98;
      for (let i = 0; i < GEODESIC.vertices.length; i++) {
        const v = GEODESIC.vertices[i];
        const x1 = v.x * cosY - v.z * sinY;
        const z1 = v.x * sinY + v.z * cosY;
        const y2 = v.y * cosX - z1 * sinX;
        const z2 = v.y * sinX + z1 * cosX;
        projected[i] = {
          x: cx + x1 * meshR,
          y: cy + y2 * meshR,
          z: z2,
        };
      }

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR * 0.99, 0, Math.PI * 2);
      ctx.clip();

      ctx.lineWidth = 0.75;
      ctx.strokeStyle = rgba(midC, 0.16);
      ctx.beginPath();
      for (let i = 0; i < GEODESIC.edges.length; i++) {
        const e = GEODESIC.edges[i];
        const p1 = projected[e.a];
        const p2 = projected[e.b];
        if ((p1.z + p2.z) * 0.5 < 0) {
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
        }
      }
      ctx.stroke();

      ctx.lineWidth = isSpeaking ? 1.2 : 1.1;
      ctx.strokeStyle = rgba(
        brightC,
        isSpeaking
          ? 0.92
          : currentState === "listening" && isMuted
          ? 0.45
          : 0.86
      );
      ctx.beginPath();
      for (let i = 0; i < GEODESIC.edges.length; i++) {
        const e = GEODESIC.edges[i];
        const p1 = projected[e.a];
        const p2 = projected[e.b];
        if ((p1.z + p2.z) * 0.5 >= 0) {
          ctx.moveTo(p1.x, p1.y);
          ctx.lineTo(p2.x, p2.y);
        }
      }
      ctx.stroke();
      ctx.restore();

      // Clean layered rim strokes (no ctx.filter blur rectangle artifacts!).
      ctx.strokeStyle = rgba(coreC, isSpeaking ? 0.24 + smoothedEnergy * 0.15 : 0.22);
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = rgba(coreC, isSpeaking ? 0.44 + smoothedEnergy * 0.18 : 0.36);
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = rgba(brightC, isSpeaking ? 0.92 : 0.86);
      ctx.lineWidth = 1.9;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();

      rafId = window.requestAnimationFrame(render);
    };

    rafId = window.requestAnimationFrame(render);

    return () => {
      window.cancelAnimationFrame(rafId);
      ro.disconnect();
    };
  }, [inputLevelRef, outputAnalyserRef, outputLevelRef]);

  const ariaLabel =
    state === "idle" || state === "error"
      ? "Start voice conversation"
      : state === "speaking"
      ? "Interrupt response"
      : muted
      ? "Unmute microphone"
      : "Mute microphone";

  const sizeClass = isFullscreen
    ? "h-full max-h-[min(780px,calc(100dvh-100px),92vw)] aspect-square"
    : "h-full max-h-[min(700px,calc(100dvh-108px),90vw)] aspect-square";

  const isSpeaking = state === "speaking";
  const ringStroke = isSpeaking
    ? "rgba(201,122,118,0.42)"
    : "rgba(104,210,242,0.34)";
  const tickStroke = isSpeaking
    ? "rgba(214,142,138,0.72)"
    : "rgba(142,230,255,0.68)";
  const cardinalColor = isSpeaking ? "text-[#C98884]/70" : "text-[#6BAAC2]/70";

  return (
    <button
      type="button"
      onClick={onActivate}
      aria-label={ariaLabel}
      className={`group relative flex items-center justify-center shrink-0 ${sizeClass} rounded-full overflow-hidden focus:outline-none focus-visible:ring-1 focus-visible:ring-[#4EC6EA]/50 cursor-pointer transition-transform duration-300 active:scale-[0.99]`}
    >
      {/* Calibrated outer HUD ring & compass ticks */}
      <svg
        viewBox="0 0 600 600"
        className="pointer-events-none absolute inset-0 w-full h-full"
        aria-hidden="true"
      >
        <g
          style={{
            animation: "spin 96s linear infinite",
            transformOrigin: "300px 300px",
          }}
        >
          <circle
            cx="300"
            cy="300"
            r="282"
            fill="none"
            stroke={ringStroke}
            strokeWidth="1"
            strokeDasharray="2 7"
          />
          <circle
            cx="300"
            cy="300"
            r="264"
            fill="none"
            stroke={ringStroke}
            strokeWidth="1.2"
            strokeDasharray="110 40 68 46 140 52"
          />
        </g>

        <g
          style={{
            animation: "spin 68s linear infinite reverse",
            transformOrigin: "300px 300px",
          }}
        >
          <circle
            cx="300"
            cy="300"
            r="246"
            fill="none"
            stroke={tickStroke}
            strokeWidth="2.2"
            strokeDasharray="82 170 50 195 96 150"
            strokeLinecap="round"
            opacity="0.52"
          />
          <polygon points="300,32 294,44 306,44" fill={tickStroke} />
          <polygon points="568,300 556,294 556,306" fill={tickStroke} />
          <polygon points="300,568 294,556 306,556" fill={tickStroke} />
          <polygon points="32,300 44,294 44,306" fill={tickStroke} />
        </g>

        {/* Crosshair ticks cleanly inside viewBox */}
        <line x1="300" y1="16" x2="300" y2="28" stroke={ringStroke} strokeWidth="1" />
        <line x1="300" y1="572" x2="300" y2="584" stroke={ringStroke} strokeWidth="1" />
        <line x1="16" y1="300" x2="28" y2="300" stroke={ringStroke} strokeWidth="1" />
        <line x1="572" y1="300" x2="584" y2="300" stroke={ringStroke} strokeWidth="1" />
      </svg>

      {/* Cardinal letters tucked neatly inside the circular frame so they never hit header text */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute top-[1.2%] left-1/2 -translate-x-1/2 font-mono text-[9px] tracking-widest ${cardinalColor}`}
      >
        N
      </span>
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bottom-[1.2%] left-1/2 -translate-x-1/2 font-mono text-[9px] tracking-widest ${cardinalColor}`}
      >
        S
      </span>
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-[1.6%] top-1/2 -translate-y-1/2 font-mono text-[9px] tracking-widest ${cardinalColor}`}
      >
        W
      </span>
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute right-[1.6%] top-1/2 -translate-y-1/2 font-mono text-[9px] tracking-widest ${cardinalColor}`}
      >
        E
      </span>

      <canvas
        ref={canvasRef}
        className="relative z-10 w-full h-full block"
        aria-hidden="true"
      />
    </button>
  );
}
