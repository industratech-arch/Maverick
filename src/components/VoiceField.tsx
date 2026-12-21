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
  bandOffset: number;
  size: number;
  alpha: number;
  phase: number;
  speed: number;
  bin: number;
  layer: number;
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

interface Palette {
  core: RGB;
  mid: RGB;
  deep: RGB;
  bright: RGB;
}

// 1. Standby / Stopped / Not listening: solid bright red (zero motion!)
const STANDBY_RED: Palette = {
  core: [255, 52, 46],
  mid: [220, 36, 32],
  deep: [122, 16, 18],
  bright: [255, 134, 126],
};

// 2. Listening: darker deep royal blue (comes alive & brightens with mic)
const LISTENING_BLUE: Palette = {
  core: [37, 99, 235],
  mid: [29, 78, 216],
  deep: [16, 42, 118],
  bright: [147, 197, 253],
};

// 3. Speaking: vivid contrasting yellow
const SPEAKING_YELLOW: Palette = {
  core: [250, 204, 21],
  mid: [202, 138, 4],
  deep: [113, 63, 18],
  bright: [254, 240, 138],
};

// 4. Thinking / Background task: vivid emerald green
const THINKING_EMERALD: Palette = {
  core: [16, 185, 129],
  mid: [5, 150, 105],
  deep: [6, 78, 59],
  bright: [110, 231, 183],
};

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpRgbInto(out: RGB, target: RGB, t: number): void {
  out[0] = lerp(out[0], target[0], t);
  out[1] = lerp(out[1], target[1], t);
  out[2] = lerp(out[2], target[2], t);
}

function rgba(c: RGB, a: number): string {
  return `rgba(${Math.round(c[0])}, ${Math.round(c[1])}, ${Math.round(c[2])}, ${Math.max(
    0,
    Math.min(1, a)
  ).toFixed(3)})`;
}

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
    let rotX = 0.22;
    let ringRot = 0;
    let scanPhase = 0;
    let pulsePhase = 0;
    let smoothedEnergy = 0;
    let smoothedLow = 0;
    let thinkMix = 0;

    // Live smoothly-interpolated palette starting in bright solid red (standby).
    const coreC: RGB = [...STANDBY_RED.core];
    const midC: RGB = [...STANDBY_RED.mid];
    const deepC: RGB = [...STANDBY_RED.deep];
    const brightC: RGB = [...STANDBY_RED.bright];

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
      const maxOuterR = minDim * 0.48;

      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.setTransform(activeDpr, 0, 0, activeDpr, 0, 0);

      const currentState = stateRef.current;
      const isMuted = mutedRef.current;
      const isSpeaking = currentState === "speaking";
      const isThinking = currentState === "thinking" || currentState === "connecting";
      const isListening = currentState === "listening" && !isMuted;
      const isStandby =
        currentState === "idle" ||
        currentState === "error" ||
        (currentState === "listening" && isMuted);

      const targetPalette = isThinking
        ? THINKING_EMERALD
        : isSpeaking
        ? SPEAKING_YELLOW
        : isListening
        ? LISTENING_BLUE
        : STANDBY_RED;

      const colorLerp = isStandby ? 0.16 : 0.12;
      lerpRgbInto(coreC, targetPalette.core, colorLerp);
      lerpRgbInto(midC, targetPalette.mid, colorLerp);
      lerpRgbInto(deepC, targetPalette.deep, colorLerp);
      lerpRgbInto(brightC, targetPalette.bright, colorLerp);

      thinkMix += ((isThinking ? 1 : 0) - thinkMix) * 0.12;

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
      } else if (isSpeaking) {
        // Gentle synthetic cadence when previewing the yellow speaking globe without live audio.
        rawEnergy = 0.34 + Math.abs(Math.sin(phase * 2.4)) * 0.28;
        rawLow = 0.22 + Math.abs(Math.sin(phase * 1.5)) * 0.2;
      } else if (isListening) {
        rawEnergy = inputLevelRef.current;
        rawLow = rawEnergy * 0.85;
      } else if (isThinking) {
        rawEnergy = 0.42 + Math.sin(phase * 3.1) * 0.18;
        rawLow = 0.25 + Math.sin(phase * 2.0) * 0.1;
      }

      smoothedEnergy = isStandby ? 0 : smoothedEnergy * 0.76 + rawEnergy * 0.24;
      smoothedLow = isStandby ? 0 : smoothedLow * 0.8 + rawLow * 0.2;

      // COMPLETELY STILL in standby / off / muted! Zero rotation, zero drift, zero pulse.
      if (!isStandby && !prefersReducedMotion) {
        const dt = isThinking
          ? 0.056
          : isSpeaking
          ? 0.042 + smoothedEnergy * 0.054
          : 0.028 + smoothedEnergy * 0.036;

        phase += dt;
        rotY += isThinking
          ? 0.0095
          : isSpeaking
          ? 0.0062 + smoothedEnergy * 0.0065
          : 0.004 + smoothedEnergy * 0.0048;
        rotX = 0.22 + Math.sin(phase * 0.28) * 0.09;
        ringRot += isThinking
          ? -0.0085
          : isSpeaking
          ? 0.0028 + smoothedEnergy * 0.003
          : 0.002 + smoothedEnergy * 0.0025;

        if (isThinking) {
          scanPhase += 0.052;
          pulsePhase = (pulsePhase + 0.018) % 1;
        } else {
          pulsePhase = 0;
        }
      }

      const sphereR =
        minDim *
        0.256 *
        (isStandby
          ? 1
          : 1 +
            smoothedLow * 0.032 +
            (prefersReducedMotion ? 0 : Math.sin(phase * 0.85) * 0.005));

      // 1. Soft circular atmospheric core glow strictly contained inside maxOuterR.
      const bgGlowR = Math.min(maxOuterR, sphereR * 2.02);
      const bgGlow = ctx.createRadialGradient(
        cx,
        cy,
        sphereR * 0.28,
        cx,
        cy,
        bgGlowR
      );
      const glowStrength = isThinking
        ? 0.3 + Math.sin(phase * 2.4) * 0.06
        : isSpeaking
        ? 0.24 + smoothedEnergy * 0.16
        : isListening
        ? 0.24 + smoothedEnergy * 0.22
        : 0.2;
      bgGlow.addColorStop(0, rgba(coreC, glowStrength));
      bgGlow.addColorStop(0.55, rgba(deepC, glowStrength * 0.55));
      bgGlow.addColorStop(1, rgba(deepC, 0));
      ctx.fillStyle = bgGlow;
      ctx.beginPath();
      ctx.arc(cx, cy, bgGlowR, 0, Math.PI * 2);
      ctx.fill();

      // 2. Smooth organic wave veils (completely static rings when in standby).
      const veilMaxR = maxOuterR * 0.88;
      const veilCount = 5;
      const veilSegs = 128;
      for (let v = 0; v < veilCount; v++) {
        const vt = v / (veilCount - 1);
        const veilBaseR = sphereR * (1.42 + vt * 0.2);
        const ampScale = isStandby
          ? 0
          : isThinking
          ? 0.065
          : isSpeaking
          ? 0.055 + smoothedEnergy * 0.11
          : 0.042 + smoothedEnergy * 0.09;

        ctx.beginPath();
        for (let i = 0; i <= veilSegs; i++) {
          const angle = (i / veilSegs) * Math.PI * 2;
          let disp = 0;
          if (!isStandby) {
            let binBoost = 0.45;
            if (isSpeaking && spectrum) {
              const sym = Math.abs(Math.sin(angle * 2 + v * 0.4));
              const bin = Math.min(spectrum.length - 1, Math.floor(sym * 36) + v * 2);
              binBoost = 0.35 + (spectrum[bin] / 255) * 1.1;
            } else if (isListening) {
              binBoost = 0.52 + smoothedEnergy * 1.0;
            } else if (isThinking) {
              binBoost = 0.72 + Math.sin(angle * 6 + phase * 2.2) * 0.32;
            }
            const w1 = Math.sin(
              angle * (4 + (v % 2)) + phase * (0.9 + v * 0.12) + v * 1.3
            );
            const w2 =
              Math.cos(angle * (6 + v) - phase * (0.75 + v * 0.09) + v * 0.8) *
              0.48;
            const w3 = Math.sin(angle * 3 - phase * 0.55 + v * 2.1) * 0.32;
            disp = (w1 + w2 + w3) * sphereR * ampScale * binBoost;
          }
          const r = Math.min(veilMaxR, veilBaseR + disp);
          const x = cx + Math.cos(angle) * r;
          const y = cy + Math.sin(angle) * r;
          if (i === 0) ctx.moveTo(x, y);
          else ctx.lineTo(x, y);
        }
        ctx.closePath();

        ctx.fillStyle = rgba(
          deepC,
          (isStandby ? 0.032 : isSpeaking ? 0.055 + smoothedEnergy * 0.035 : 0.05) *
            (1 - vt * 0.45)
        );
        ctx.fill();
        ctx.strokeStyle = rgba(
          v === 0 || v === veilCount - 1 ? coreC : midC,
          (isStandby
            ? 0.28
            : isThinking
            ? 0.32
            : isSpeaking
            ? 0.26 + smoothedEnergy * 0.22
            : 0.24 + smoothedEnergy * 0.22) *
            (1 - vt * 0.26)
        );
        ctx.lineWidth = v === veilCount - 1 ? 1.2 : 0.95;
        ctx.stroke();
      }

      // 2b. Thinking-only expanding concentric sonar radar pulses (emerald green!)
      if (thinkMix > 0.05 && !isStandby) {
        for (let p = 0; p < 2; p++) {
          const pp = (pulsePhase + p * 0.5) % 1;
          const pr = sphereR * 1.02 + pp * (maxOuterR * 0.88 - sphereR * 1.02);
          const pa = (1 - pp) * 0.55 * thinkMix;
          ctx.strokeStyle = rgba(brightC, pa);
          ctx.lineWidth = 1.6;
          ctx.beginPath();
          ctx.arc(cx, cy, pr, 0, Math.PI * 2);
          ctx.stroke();
        }
      }

      // 3. Outer dots (completely stationary in standby, reactive when alive).
      const dotBaseFreqMult = isStandby ? 0 : isThinking ? 0.85 : isSpeaking ? 1 : 0.55;
      const dotFadeStart = maxOuterR * 0.82;
      const dotHardMax = maxOuterR * 0.975;

      for (let i = 0; i < OUTER_DOTS.length; i++) {
        const d = OUTER_DOTS[i];
        const a = isStandby
          ? d.angle
          : d.angle + ringRot * (d.layer === 2 ? -0.35 : d.layer === 1 ? 0.25 : 0.48);

        let binVal = 0;
        let idleDrift = 0;
        let reverb = 0;
        let organicWave = 0;

        if (!isStandby) {
          if (isSpeaking && spectrum) {
            binVal = spectrum[d.bin] / 255;
          } else if (isListening) {
            binVal = smoothedEnergy * (0.45 + 0.55 * Math.sin(d.phase + phase * 1.4));
          } else if (isThinking) {
            binVal = 0.35 + 0.65 * Math.max(0, Math.sin(d.phase + phase * 2.8));
          }

          idleDrift = prefersReducedMotion
            ? 0
            : Math.sin(phase * d.speed + d.phase) * 0.02;
          reverb = prefersReducedMotion
            ? 0
            : (binVal * 0.18 + smoothedEnergy * 0.12) *
              dotBaseFreqMult *
              (d.layer === 2 ? 1.2 : d.layer === 1 ? 0.85 : 0.6);
          organicWave = prefersReducedMotion
            ? 0
            : Math.sin(a * 4 + phase * 0.9 + d.layer) *
              (0.028 + smoothedEnergy * 0.035);
        }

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
            0.96,
            d.alpha *
              (isStandby
                ? 0.62
                : isThinking
                ? 0.78 + binVal * 0.95
                : isSpeaking
                ? 0.72 + binVal * 1.05 + smoothedEnergy * 0.4
                : 0.72 + smoothedEnergy * 0.85)
          ) * edgeFade;

        if (dotAlpha <= 0.01) continue;

        const dotR =
          d.size *
          (1 +
            binVal * 0.75 * dotBaseFreqMult +
            smoothedEnergy * 0.22 * dotBaseFreqMult);

        ctx.fillStyle =
          !isStandby && ((d.layer === 2 && binVal > 0.35 && isSpeaking) || (isThinking && binVal > 0.72))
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
        let segEnergy = 0.32;
        if (!isStandby) {
          segEnergy = 0.22 + 0.14 * Math.sin(i * 0.65 + phase * 0.9);
          if (isSpeaking && spectrum) {
            const sym = Math.abs(Math.sin((i / segCount) * Math.PI * 2));
            const bin = Math.min(spectrum.length - 1, Math.floor(sym * 36));
            segEnergy = 0.22 + (spectrum[bin] / 255) * 0.82;
          } else if (isListening) {
            segEnergy =
              0.24 +
              smoothedEnergy * (0.45 + 0.45 * Math.sin(i * 0.8 - phase * 1.6));
          } else if (isThinking) {
            // Sweeping emerald loading wave around the 44 segments!
            const wavePos = (phase * 6.5) % segCount;
            const dist = Math.min(
              Math.abs(i - wavePos),
              segCount - Math.abs(i - wavePos)
            );
            segEnergy = dist < 9 ? 1 - dist / 9 : 0.12;
          }
        }

        const segOuterR =
          segOuterBase +
          (isStandby ? 0 : segEnergy * (sphereR * (isSpeaking ? 0.095 : isThinking ? 0.08 : 0.055)));
        ctx.beginPath();
        ctx.arc(cx, cy, segOuterR, a0, a1);
        ctx.arc(cx, cy, segInnerR, a1, a0, true);
        ctx.closePath();

        ctx.fillStyle = rgba(
          segEnergy > 0.55 || isStandby ? coreC : deepC,
          Math.min(0.76, (isStandby ? 0.42 : 0.22 + segEnergy * 0.52))
        );
        ctx.fill();
        ctx.strokeStyle = rgba(isStandby ? brightC : midC, isStandby ? 0.35 : 0.22 + segEnergy * 0.2);
        ctx.lineWidth = 0.65;
        ctx.stroke();
      }

      // 5. Crisp luminous rim halo hugging the geodesic sphere.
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
        rgba(
          coreC,
          isStandby
            ? 0.68
            : isThinking
            ? 0.72 + Math.sin(phase * 3) * 0.12
            : isSpeaking
            ? 0.6 + smoothedEnergy * 0.18
            : 0.66 + smoothedEnergy * 0.24
        )
      );
      rimGrad.addColorStop(0.45, rgba(coreC, isStandby ? 0.24 : 0.2));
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
      sphereBg.addColorStop(0, rgba(deepC, isStandby ? 0.56 : 0.46));
      sphereBg.addColorStop(0.72, "rgba(4, 10, 16, 0.88)");
      sphereBg.addColorStop(1, "rgba(2, 6, 10, 0.96)");
      ctx.fillStyle = sphereBg;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.fill();

      // 6. 3D geodesic wireframe sphere (static when in standby!).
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

      // Back edges
      ctx.lineWidth = 0.78;
      ctx.strokeStyle = rgba(midC, isStandby ? 0.28 : 0.22);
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

      // Front edges
      ctx.lineWidth = isSpeaking ? 1.2 : 1.15;
      ctx.strokeStyle = rgba(
        brightC,
        isStandby ? 0.9 : isThinking ? 0.92 : isSpeaking ? 0.88 : 0.92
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

      // 6b. Distinct Emerald Thinking Effect: vertical radar scan sweep + glowing synaptic nodes!
      if (thinkMix > 0.05 && !isStandby) {
        const scanNorm = Math.sin(scanPhase); // -1..1
        const scanY = cy + scanNorm * sphereR * 0.92;
        const bandH = sphereR * 0.34;
        const scanGrad = ctx.createLinearGradient(0, scanY - bandH, 0, scanY + bandH);
        scanGrad.addColorStop(0, rgba(coreC, 0));
        scanGrad.addColorStop(0.5, rgba(brightC, 0.36 * thinkMix));
        scanGrad.addColorStop(1, rgba(coreC, 0));
        ctx.fillStyle = scanGrad;
        ctx.fillRect(cx - sphereR, scanY - bandH, sphereR * 2, bandH * 2);

        ctx.strokeStyle = rgba(brightC, 0.85 * thinkMix);
        ctx.lineWidth = 1.6;
        ctx.beginPath();
        ctx.moveTo(cx - sphereR, scanY);
        ctx.lineTo(cx + sphereR, scanY);
        ctx.stroke();

        // Highlight front-facing vertices touched by the emerald scan wave!
        for (let i = 0; i < projected.length; i++) {
          const p = projected[i];
          if (p.z < 0) continue;
          const dy = Math.abs(p.y - scanY);
          if (dy < sphereR * 0.24) {
            const intensity = (1 - dy / (sphereR * 0.24)) * thinkMix;
            ctx.fillStyle = rgba(brightC, 0.92 * intensity);
            ctx.beginPath();
            ctx.arc(p.x, p.y, 1.8 + intensity * 2.2, 0, Math.PI * 2);
            ctx.fill();
          }
        }
      }

      ctx.restore();

      // 6c. Two tilted emerald orbital scanner rings when thinking!
      if (thinkMix > 0.05 && !isStandby) {
        ctx.save();
        ctx.translate(cx, cy);
        ctx.rotate(phase * 0.55);
        ctx.strokeStyle = rgba(brightC, 0.72 * thinkMix);
        ctx.lineWidth = 1.8;
        ctx.setLineDash([28, 16, 10, 16]);
        ctx.beginPath();
        ctx.ellipse(0, 0, sphereR * 1.14, sphereR * 0.44, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.rotate(-phase * 1.2 + Math.PI * 0.42);
        ctx.strokeStyle = rgba(coreC, 0.58 * thinkMix);
        ctx.lineWidth = 1.3;
        ctx.setLineDash([18, 22]);
        ctx.beginPath();
        ctx.ellipse(0, 0, sphereR * 1.12, sphereR * 0.36, 0, 0, Math.PI * 2);
        ctx.stroke();
        ctx.restore();
      }

      // Clean layered rim strokes.
      ctx.strokeStyle = rgba(
        coreC,
        isStandby ? 0.36 : isThinking ? 0.34 : isSpeaking ? 0.24 + smoothedEnergy * 0.14 : 0.28 + smoothedEnergy * 0.2
      );
      ctx.lineWidth = 7;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = rgba(
        coreC,
        isStandby ? 0.62 : isThinking ? 0.56 : isSpeaking ? 0.42 + smoothedEnergy * 0.16 : 0.48 + smoothedEnergy * 0.2
      );
      ctx.lineWidth = 3.2;
      ctx.beginPath();
      ctx.arc(cx, cy, sphereR, 0, Math.PI * 2);
      ctx.stroke();

      ctx.strokeStyle = rgba(brightC, isStandby ? 0.96 : 0.92);
      ctx.lineWidth = 2;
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

  // Scale cleanly across preview windows, 1080p, 1440p, and 4K monitors with no hardcoded 700px cap!
  const sizeClass = isFullscreen
    ? "h-[min(calc(100dvh-72px),94vw)] md:h-[min(calc(100dvh-68px),calc(100vw-460px))] md:max-w-[calc(100vw-460px)] aspect-square"
    : "h-[min(calc(100dvh-84px),92vw)] md:h-[min(calc(100dvh-76px),calc(100vw-470px))] md:max-w-[calc(100vw-470px)] aspect-square";

  const isStandby =
    state === "idle" || state === "error" || (state === "listening" && muted);
  const isThinking = state === "thinking" || state === "connecting";
  const isSpeaking = state === "speaking";

  const ringStroke = isThinking
    ? "rgba(16,185,129,0.52)"
    : isSpeaking
    ? "rgba(250,204,21,0.54)"
    : isStandby
    ? "rgba(255,59,48,0.54)"
    : "rgba(59,130,246,0.46)";
  const tickStroke = isThinking
    ? "rgba(110,231,183,0.88)"
    : isSpeaking
    ? "rgba(254,240,138,0.9)"
    : isStandby
    ? "rgba(255,102,92,0.88)"
    : "rgba(147,197,253,0.8)";
  const cardinalColor = isThinking
    ? "text-[#34D399]/80"
    : isSpeaking
    ? "text-[#FDE047]/85"
    : isStandby
    ? "text-[#FF5E54]/80"
    : "text-[#60A5FA]/80";

  // Freeze SVG outer rings COMPLETELY when in standby / off / stopped / muted!
  const outerRingAnim = isStandby
    ? "none"
    : isThinking
    ? "spin 18s linear infinite"
    : "spin 96s linear infinite";
  const innerRingAnim = isStandby
    ? "none"
    : isThinking
    ? "spin 11s linear infinite reverse"
    : "spin 68s linear infinite reverse";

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
            animation: outerRingAnim,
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
            animation: innerRingAnim,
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
            opacity="0.6"
          />
          <polygon points="300,32 294,44 306,44" fill={tickStroke} />
          <polygon points="568,300 556,294 556,306" fill={tickStroke} />
          <polygon points="300,568 294,556 306,556" fill={tickStroke} />
          <polygon points="32,300 44,294 44,306" fill={tickStroke} />
        </g>

        <line x1="300" y1="16" x2="300" y2="28" stroke={ringStroke} strokeWidth="1" />
        <line x1="300" y1="572" x2="300" y2="584" stroke={ringStroke} strokeWidth="1" />
        <line x1="16" y1="300" x2="28" y2="300" stroke={ringStroke} strokeWidth="1" />
        <line x1="572" y1="300" x2="584" y2="300" stroke={ringStroke} strokeWidth="1" />
      </svg>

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
