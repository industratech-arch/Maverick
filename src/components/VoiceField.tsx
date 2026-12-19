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
  bandOffset: number; // radial multiplier relative to outer wave ring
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

// Deterministic pseudo-random helper so dot distribution looks natural and consistent.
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
      layer === 0 ? 1.56 + r1 * 0.22 : layer === 1 ? 1.7 + r1 * 0.26 : 1.88 + r1 * 0.34;
    dots.push({
      angle: r2 * Math.PI * 2,
      bandOffset: baseBand,
      size: layer === 2 ? 0.8 + r3 * 1.35 : 0.7 + r3 * 1.05,
      alpha: layer === 2 ? 0.26 + r4 * 0.48 : 0.18 + r4 * 0.42,
      phase: r4 * Math.PI * 2,
      speed: 0.45 + r3 * 1.1,
      bin: i % 44,
      layer,
    });
  }
  return dots;
}

const GEODESIC = buildGeodesicSphere(2); // 320 crisp equilateral triangles matching reference density
const OUTER_DOTS = buildOuterDots(640);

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

// Listening palette: calm cool blue-teal
const BLUE_CORE: RGB = [72, 192, 224];
const BLUE_MID: RGB = [42, 146, 196];
const BLUE_DEEP: RGB = [20, 78, 118];
const BLUE_BRIGHT: RGB = [205, 240, 250];

// Speaking palette: muted, subdued dull red (refined garnet / dusty crimson)
const RED_CORE: RGB = [176, 84, 82];
const RED_MID: RGB = [142, 62, 62];
const RED_DEEP: RGB = [82, 34, 38];
const RED_BRIGHT: RGB = [224, 178, 174];

// Muted / idle tint
const MUTED_CORE: RGB = [96, 116, 138];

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
    let redMix = 0; // 0 = blue (listening), 1 = dull red (speaking)
    let muteMix = 0;
    let freqData = new Uint8Array(128);

    const resize = () => {
      const rect = canvas.getBoundingClientRect();
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      const size = Math.max(260, Math.round(rect.width));
      canvas.width = size * dpr;
      canvas.height = size * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };

    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const render = () => {
      const rect = canvas.getBoundingClientRect();
      const size = rect.width;
      const cx = size * 0.5;
      const cy = size * 0.5;

      const currentState = stateRef.current;
      const isMuted = mutedRef.current;
      const isSpeaking = currentState === "speaking";
      const isListening = currentState === "listening" && !isMuted;
      const isConnecting = currentState === "connecting";
      const isError = currentState === "error";

      // Smoothly blend between calm blue (listening) and muted dull red (speaking).
      const targetRed = isSpeaking || isError ? 1 : 0;
      redMix += (targetRed - redMix) * 0.065;

      const targetMute = currentState === "listening" && isMuted ? 1 : 0;
      muteMix += (targetMute - muteMix) * 0.08;

      const coreC = lerpRgb(lerpRgb(BLUE_CORE, RED_CORE, redMix), MUTED_CORE, muteMix * 0.72);
      const midC = lerpRgb(lerpRgb(BLUE_MID, RED_MID, redMix), MUTED_CORE, muteMix * 0.8);
      const deepC = lerpRgb(lerpRgb(BLUE_DEEP, RED_DEEP, redMix), [38, 48, 62], muteMix * 0.75);
      const brightC = lerpRgb(lerpRgb(BLUE_BRIGHT, RED_BRIGHT, redMix), [182, 194, 208], muteMix * 0.6);

      // Sample real-time audio energy and frequency bands.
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
        rawEnergy = Math.min(1, (sum / (bins * 255)) * 2.15);
        rawLow = Math.min(1, (lowSum / (lowBins * 255)) * 1.9);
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
        ? 0.044 + smoothedEnergy * 0.055
        : isListening
        ? 0.026 + smoothedEnergy * 0.032
        : isConnecting
        ? 0.04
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
        ? 0.0028 + smoothedEnergy * 0.003
        : isConnecting
        ? 0.006
        : 0.0012;

      const sphereR =
        size *
        0.195 *
        (1 + smoothedLow * 0.038 + (prefersReducedMotion ? 0 : Math.sin(phase * 0.7) * 0.006));

      ctx.clearRect(0, 0, size, size);

      // 1. Soft atmospheric core glow behind the entire emblem.
      const bgGlowR = sphereR * (2.45 + smoothedEnergy * 0.35);
      const bgGlow = ctx.createRadialGradient(cx, cy, sphereR * 0.35, cx, cy, bgGlowR);
      const glowStrength = isSpeaking
        ? 0.26 + smoothedEnergy * 0.18
        : isListening
        ? 0.2 + smoothedEnergy * 0.15
        : isConnecting
        ? 0.2
        : 0.13;
      bgGlow.addColorStop(0, rgba(coreC, glowStrength));
      bgGlow.addColorStop(0.45, rgba(deepC, glowStrength * 0.65));
      bgGlow.addColorStop(1, rgba(deepC, 0));
      ctx.fillStyle = bgGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, bgGlowR, 0, Math.PI * 2);
      ctx.fill();

      // 2. Layered organic silk/mist wave veils wrapping the segmented ring.
      const veilCount = 5;
      const veilSegs = 120;
      for (let v = 0; v < veilCount; v++) {
        const vt = v / (veilCount - 1);
        const veilBaseR = sphereR * (1.62 + vt * 0.26);
        const ampScale = isSpeaking
          ? 0.08 + smoothedEnergy * 0.19
          : isListening
          ? 0.05 + smoothedEnergy * 0.11
          : isConnecting
          ? 0.07
          : 0.038;

        ctx.beginPath();
        for (let i = 0; i <= veilSegs; i++) {
          const angle = (i / veilSegs) * Math.PI * 2;
          let binBoost = 0.4;
          if (isSpeaking && spectrum) {
            const sym = Math.abs(Math.sin(angle * 2 + v * 0.4));
            const bin = Math.min(spectrum.length - 1, Math.floor(sym * 36) + v * 2);
            binBoost = 0.3 + (spectrum[bin] / 255) * 1.45;
          } else if (isListening) {
            binBoost = 0.4 + smoothedEnergy * 1.1;
          }

          const w1 = Math.sin(angle * (4 + (v % 2)) + phase * (0.9 + v * 0.12) + v * 1.3);
          const w2 = Math.cos(angle * (6 + v) - phase * (0.75 + v * 0.09) + v * 0.8) * 0.52;
          const w3 = Math.sin(angle * 3 - phase * 0.55 + v * 2.1) * 0.35;
          const disp = (w1 + w2 + w3) * sphereR * ampScale * binBoost;
          const r = veilBaseR + disp;
          const x = cx + Math.cos(angle) * r;
          const y = cy + Math.sin(angle) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();

        // Translucent deep mist band fill + fine edge highlight.
        ctx.fillStyle = rgba(deepC, (isSpeaking ? 0.06 + smoothedEnergy * 0.05 : 0.05) * (1 - vt * 0.45));
        ctx.fill();
        ctx.strokeStyle = rgba(
          v === 0 || v === veilCount - 1 ? coreC : midC,
          (isSpeaking ? 0.24 + smoothedEnergy * 0.26 : isListening ? 0.18 + smoothedEnergy * 0.14 : 0.15) *
            (1 - vt * 0.28)
        );
        ctx.lineWidth = v === veilCount - 1 ? 1.3 : 1;
        ctx.stroke();
      }

      // 3. Outer reverberating dots / particles (react directly to Maverick speaking!).
      const dotBaseFreqMult = isSpeaking ? 1 : isListening ? 0.45 : 0.1;
      for (let i = 0; i < OUTER_DOTS.length; i++) {
        const d = OUTER_DOTS[i];
        const a = d.angle + ringRot * (d.layer === 2 ? -0.4 : d.layer === 1 ? 0.25 : 0.5);

        let binVal = 0;
        if (isSpeaking && spectrum) {
          binVal = spectrum[d.bin] / 255;
        } else if (isListening) {
          binVal = smoothedEnergy * (0.45 + 0.55 * Math.sin(d.phase + phase * 1.4));
        }

        const idleDrift = prefersReducedMotion
          ? 0
          : Math.sin(phase * d.speed + d.phase) * 0.028;

        // Strong outward radial reverberation on outer dots when Maverick speaks.
        const reverb = prefersReducedMotion
          ? 0
          : (binVal * 0.34 + smoothedEnergy * 0.22) *
            dotBaseFreqMult *
            (d.layer === 2 ? 1.35 : d.layer === 1 ? 0.95 : 0.65);

        const organicWave = prefersReducedMotion
          ? 0
          : Math.sin(a * 4 + phase * 0.9 + d.layer) * (0.04 + smoothedEnergy * 0.06);

        const r = sphereR * (d.bandOffset + idleDrift + organicWave + reverb);
        const x = cx + Math.cos(a) * r;
        const y = cy + Math.sin(a) * r;

        const dotAlpha = Math.min(
          0.95,
          d.alpha *
            (isSpeaking
              ? 0.72 + binVal * 1.2 + smoothedEnergy * 0.55
              : isListening
              ? 0.58 + smoothedEnergy * 0.6
              : currentState === "listening" && isMuted
              ? 0.28
              : 0.45)
        );

        const dotR = d.size * (1 + binVal * 0.95 * dotBaseFreqMult + smoothedEnergy * 0.25 * dotBaseFreqMult);

        ctx.fillStyle =
          d.layer === 2 && binVal > 0.35 && isSpeaking
            ? rgba(brightC, dotAlpha)
            : rgba(d.layer === 0 ? midC : coreC, dotAlpha);
        ctx.beginPath();
        ctx.arc(x, y, dotR, 0, Math.PI * 2);
        ctx.fill();
      }

      // 4. Segmented radial meter ring (clean translucent blocks around the core).
      const segCount = 40;
      const segInnerR = sphereR * 1.26;
      const segOuterBase = sphereR * 1.5;
      const gap = 0.028;
      const span = (Math.PI * 2) / segCount;

      ctx.save();
      for (let i = 0; i < segCount; i++) {
        const a0 = i * span + gap * 0.5 + ringRot;
        const a1 = (i + 1) * span - gap * 0.5 + ringRot;
        let segEnergy = 0.16 + 0.12 * Math.sin(i * 0.65 + phase * 0.9);
        if (isSpeaking && spectrum) {
          const sym = Math.abs(Math.sin((i / segCount) * Math.PI * 2));
          const bin = Math.min(spectrum.length - 1, Math.floor(sym * 36));
          segEnergy = 0.22 + (spectrum[bin] / 255) * 0.85;
        } else if (isListening) {
          segEnergy = 0.18 + smoothedEnergy * (0.4 + 0.45 * Math.sin(i * 0.8 - phase * 1.4));
        }

        const segOuterR = segOuterBase + segEnergy * (sphereR * (isSpeaking ? 0.11 : 0.05));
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
      ctx.restore();

      // 5. Crisp luminous rim halo hugging the geodesic sphere.
      ctx.save();
      const rimGlowR = sphereR * 1.18;
      const rimGrad = ctx.createRadialGradient(cx, cy, sphereR * 0.88, cx, cy, rimGlowR);
      rimGrad.addColorStop(0, rgba(coreC, isSpeaking ? 0.68 + smoothedEnergy * 0.22 : 0.58));
      rimGrad.addColorStop(0.5, rgba(coreC, isSpeaking ? 0.24 : 0.18));
      rimGrad.addColorStop(1, rgba(coreC, 0));
      ctx.fillStyle = rimGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, rimGlowR, 0, Math.PI * 2);
      ctx.fill();

      // Dark obsidian inner sphere backing so the front wireframe reads razor-sharp.
      const sphereBg = ctx.createRadialGradient(
        cx - sphereR * 0.22,
        cy - sphereR * 0.24,
        sphereR * 0.08,
        cx,
        cy,
        sphereR
      );
      sphereBg.addColorStop(0, rgba(deepC, 0.36));
      sphereBg.addColorStop(0.7, "rgba(4, 10, 16, 0.88)");
      sphereBg.addColorStop(1, "rgba(2, 6, 10, 0.96)");
      ctx.fillStyle = sphereBg;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();

      // 6. 3D rotating triangulated geodesic wireframe sphere.
      const cosY = Math.cos(rotY);
      const sinY = Math.sin(rotY);
      const cosX = Math.cos(rotX);
      const sinX = Math.sin(rotX);

      const projected: Array<{ x: number; y: number; z: number }> = new Array(
        GEODESIC.vertices.length
      );
      for (let i = 0; i < GEODESIC.vertices.length; i++) {
        const v = GEODESIC.vertices[i];
        // Subtle radial breath on the geodesic mesh when speaking loudly.
        const r = sphereR * 0.975;
        const x1 = v.x * cosY - v.z * sinY;
        const z1 = v.x * sinY + v.z * cosY;
        const y2 = v.y * cosX - z1 * sinX;
        const z2 = v.y * sinX + z1 * cosX;
        projected[i] = {
          x: cx + x1 * r,
          y: cy + y2 * r,
          z: z2,
        };
      }

      ctx.save();
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR * 0.985, 0, Math.PI * 2);
      ctx.clip();

      // Back edges drawn subtly first, then crisp front edges.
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

      // Front hemisphere edges crisp bright white tinted slightly toward active state.
      ctx.lineWidth = isSpeaking ? 1.15 : 1.05;
      ctx.strokeStyle = rgba(brightC, isSpeaking ? 0.92 : currentState === "listening" && isMuted ? 0.45 : 0.85);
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

      // Sharp outer luminous ring stroke around the geodesic globe.
      ctx.save();
      ctx.strokeStyle = rgba(brightC, isSpeaking ? 0.88 : 0.82);
      ctx.lineWidth = 2.2;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = rgba(coreC, isSpeaking ? 0.72 + smoothedEnergy * 0.2 : 0.55);
      ctx.lineWidth = 5;
      ctx.filter = "blur(5px)";
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();
      ctx.filter = "none";
      ctx.restore();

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
    ? "w-[320px] h-[320px] sm:w-[460px] sm:h-[460px] lg:w-[560px] lg:h-[560px]"
    : "w-[300px] h-[300px] sm:w-[410px] sm:h-[410px] lg:w-[480px] lg:h-[480px]";

  return (
    <button
      type="button"
      onClick={onActivate}
      aria-label={ariaLabel}
      className={`group relative flex items-center justify-center ${sizeClass} rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-[#48C0E0]/70 focus-visible:ring-offset-4 focus-visible:ring-offset-[#060A12] cursor-pointer transition-transform duration-300 active:scale-[0.985]`}
    >
      <canvas
        ref={canvasRef}
        className="w-full h-full block"
        aria-hidden="true"
      />
    </button>
  );
}
