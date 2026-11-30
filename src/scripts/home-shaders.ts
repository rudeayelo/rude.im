// Homepage shaders (shaders.com, WebGPU). Dark theme: chrome lettermark + satin
// background. Light theme: the "Printed Layers 3" hologram lettermark on the
// plain white page (no background shader).
// The page works without this script. The flat lettermark stays visible until a
// rendered frame contains the mark, returns at once during a device loss, and
// stays for good (background stopped and hidden) if the logo can't be drawn.

import type { ShaderInstance } from "shaders/js";

const LOGO_ID = "logo";
const SATIN_ID = "satin";
const LOGO_SPEED = 0.5;
const SATIN_SPEED = 1.13;

// Light theme: Shaders Pro preset "Printed Layers 3" (fec20846-7c2f-4dfc-8c7e-
// 531b3243c631), as exported by the Shaders MCP, with the owner's editor values
// where they differ (marked "owner") and our own logo SVG/SDF instead of the
// preset's. The preset's StudioBackground layer is left out: the owner chose
// the plain white page. Every light-theme value lives here.
const PRINTED_LAYERS = {
  toneMapping: "cineon",
  hologram: {
    brightness: 3,
    center: { x: 0.5, y: 0.5 },
    color: "#ABAEB0", // owner; preset #FFFFFF
    depthLines: 1,
    depthScale: 35, // owner; preset 28
    distortion: 0.07,
    edgeGlow: 2.5, // owner; preset 0.81
    edgeSoftness: 1,
    fill: 0.48,
    flicker: 0,
    grain: 0.36, // owner (same as the preset)
    scale: 0.44, // owner; the preset leaves the default (1)
    scanlines: 0,
    scanlineScale: 146, // owner (same as the preset)
    scanlineSpeed: 1.77,
    speed: 0.5, // owner; preset 1.03
    sweep: 0.03,
  },
  shape: { type: "svg", geometry: "extrude", depth: 0.5, bevel: 0.1, rotX: -39, rotZ: 0 },
  // The preset tilts the mark with the mouse; see logoShape().
  rotY: { type: "mouse", axis: "x", outputMin: -15, outputMax: 15, smoothing: 0.7, momentum: 0.15 },
  chromaticAberration: {
    strength: 0.03, // owner; preset 0.05
    // Ours: on a transparent canvas the filter's red/blue taps fringe in
    // saturated colours; lighten keeps them faint, as in the preset.
    blendMode: "lighten",
  },
} as const;

const SDF_URL = "/brand/logo_sdf.bin";
const SDF_TIMEOUT_MS = 10_000;
// Visible rendering time the chrome canvas gets to show the mark.
const MARK_TIMEOUT_MS = 5_000;
// Opaque share of a 64 × 64 readback that counts as the mark (it covers ~14 %).
const MARK_MIN_COVERAGE = 0.03;

// `onError` reasons after which a shader never draws again. Any other reason is
// a recoverable device loss that the library rebuilds from on its own.
const TERMINAL_REASONS = new Set([
  "unsupported", "no-adapter", "no-device", "init-failed", "device-lost", "out-of-memory",
  "gpu-error", "render-failed", "limit-exceeded", "unrecoverable", "rebuild_failed",
]);

type LayerState = "pending" | "ready" | "failed";

// How long the loop keeps running in view after a motion update before a
// reduced-motion pause. Shaders 4.0.7 has no "frame drawn" signal and skips any
// frame less than 15.67 ms after its last draw (so at 150 Hz two frames can
// both be skipped). Time, not a frame count: several draws at any refresh rate.
const SETTLE_MS = 100;

type Layer = {
  canvas: HTMLCanvasElement;
  /** Root data attribute: absent while pending, then "ready" or "failed". */
  stateKey: "logoShader" | "backgroundShader";
  state: LayerState;
  shader?: ShaderInstance;
  /** Props per component id for moving (false) or still (true). */
  motion: (still: boolean) => Record<string, Record<string, unknown>>;
  /** The queued mark check, if any. */
  frame?: number;
  /** False while a device-loss rebuild hasn't drawn its first frame yet. */
  drawing?: boolean;
  /** The queued check that pauses once the still props have been drawn. */
  settle?: number;
  /** Whether the canvas is in view (Shaders skips draws when it isn't). */
  inView?: boolean;
  /** When the canvas last came into view (performance.now()). */
  inViewSince?: number;
  /** A pause put off because the canvas was out of view. */
  settleInView?: boolean;
};

// Set before first paint by the head script (?theme= override, else the system).
const theme = document.documentElement.dataset.theme === "light" ? "light" : "dark";

// Without matchMedia: motion allowed, no fine pointer (the light mark stays level).
const media = (query: string) =>
  typeof window.matchMedia === "function" ? window.matchMedia(query) : undefined;
const reducedMotion = media("(prefers-reduced-motion: reduce)");
const isStill = () => reducedMotion?.matches ?? false;
// A mouse to tilt the light mark with; touch screens keep it level.
const finePointer = media("(hover: hover) and (pointer: fine)");

// The light mark's shape. Shaders redraws on pointer moves even while paused,
// so a still mark (reduced motion, no mouse) gets a fixed rotY, not the driver.
const logoShape = (still: boolean) => ({
  ...PRINTED_LAYERS.shape,
  svgUrl: "/brand/logo.svg",
  rotY: still || !finePointer?.matches ? 0 : PRINTED_LAYERS.rotY,
});

const createLayer = (selector: string, stateKey: Layer["stateKey"], motion: Layer["motion"]) => {
  const canvas = document.querySelector<HTMLCanvasElement>(selector);
  return canvas ? ({ canvas, stateKey, state: "pending", motion } satisfies Layer) : undefined;
};

const logo: Layer | undefined = createLayer("[data-logo-canvas]", "logoShader", (still) =>
  theme === "light"
    ? {
        [LOGO_ID]: {
          speed: still ? 0 : PRINTED_LAYERS.hologram.speed,
          shape: logoShape(still),
        },
      }
    : { [LOGO_ID]: { speed: still ? 0 : LOGO_SPEED } },
);
// Light has no background shader: the page itself is white.
const background: Layer | undefined =
  theme === "dark"
    ? createLayer("[data-background-canvas]", "backgroundShader", (still) => ({
        [SATIN_ID]: { speed: still ? 0 : SATIN_SPEED },
      }))
    : undefined;
const layers = [logo, background].filter((layer): layer is Layer => !!layer);

// Shaders fetches the SDF blob URL again whenever it rebuilds after a device
// loss, so the URL is only revoked once nothing can draw any more.
const sdfRequest = new AbortController();
let sdfTimer: number | undefined;
let sdfUrl: string | undefined;
let tornDown = false;

const setState = (layer: Layer, state: LayerState) => {
  layer.state = state;
  const { dataset } = document.documentElement;
  if (state === "pending") delete dataset[layer.stateKey];
  else dataset[layer.stateKey] = state;
};

const fail = (layer: Layer, reason: string) => {
  if (layer.state === "failed") return;
  if (layer.frame !== undefined) cancelAnimationFrame(layer.frame);
  if (layer.settle !== undefined) cancelAnimationFrame(layer.settle);
  setState(layer, "failed");
  layer.shader?.destroy();
  console.info(`[home] ${layer.stateKey} unavailable (${reason}); showing the static fallback.`);

  // One fallback state: no chrome logo, no animated cloth either.
  if (layer === logo && background && background.state !== "failed") {
    fail(background, `logo ${reason}`);
  } else if (layers.every((each) => each.state === "failed")) {
    teardown();
  }
};

const failAll = (reason: string) => layers.forEach((layer) => fail(layer, reason));

const applyMotion = (layer: Layer) => {
  const { shader } = layer;
  if (!shader || layer.state === "failed") return;

  for (const [id, props] of Object.entries(layer.motion(isStill()))) shader.update(id, props);
  if (layer.settle !== undefined) cancelAnimationFrame(layer.settle);
  layer.settle = undefined;
  layer.settleInView = false;
  // Stopping the loop is what stops the GPU work (a paused shader still
  // redraws on resize). Reduced motion waits for "ready": the mark check needs
  // live frames, and a loop paused before the SDF upload keeps an empty frame.
  if (document.hidden) shader.pause();
  else if (isStill() && layer.state === "ready") {
    // Shaders draws updated props only on a later frame of its loop, so keep
    // the loop running (the level pose, speed 0) for SETTLE_MS in view, then stop.
    shader.resume();
    const updatedAt = performance.now();
    const check = () => {
      layer.settle = undefined;
      if (layer.state !== "ready" || !isStill() || document.hidden) return;
      // Out of view, Shaders skips draws (and doesn't redraw on return), so the
      // pause waits until the canvas is back: see inView below.
      if (layer.inView === false) {
        layer.settleInView = true;
        return;
      }
      const since = Math.max(updatedAt, layer.inViewSince ?? 0);
      if (performance.now() - since < SETTLE_MS) layer.settle = requestAnimationFrame(check);
      else shader.pause();
    };
    layer.settle = requestAnimationFrame(check);
  } else shader.resume();
};

// Tracks whether each canvas is in view, with the same margin Shaders uses for
// its own draw skipping, and finishes a settle that was put off out of view.
const inView =
  typeof IntersectionObserver === "function"
    ? new IntersectionObserver(
        (entries) => {
          for (const entry of entries) {
            const layer = layers.find((each) => each.canvas === entry.target);
            if (!layer) continue;
            if (entry.isIntersecting && layer.inView !== true) layer.inViewSince = performance.now();
            layer.inView = entry.isIntersecting;
            if (entry.isIntersecting && layer.settleInView) applyMotion(layer);
          }
        },
        { rootMargin: "128px" },
      )
    : undefined;
layers.forEach((layer) => inView?.observe(layer.canvas));

const applyMotionToAll = () => layers.forEach(applyMotion);
reducedMotion?.addEventListener("change", applyMotionToAll);
document.addEventListener("visibilitychange", applyMotionToAll);

// Once nothing can draw: stop the SDF request, free its blob, stop listening.
const teardown = () => {
  tornDown = true;
  clearTimeout(sdfTimer);
  sdfRequest.abort();
  if (sdfUrl) URL.revokeObjectURL(sdfUrl);
  reducedMotion?.removeEventListener("change", applyMotionToAll);
  document.removeEventListener("visibilitychange", applyMotionToAll);
  inView?.disconnect();
};

const setReady = (layer: Layer) => {
  if (layer.state === "failed") return;
  setState(layer, "ready");
  applyMotion(layer);
};

// A WebGPU canvas only reads back while frames are being presented, which is
// why the logo keeps animating (at speed 0 under reduced motion) until then.
const probe = document.createElement("canvas");
probe.width = probe.height = 64;
const probeContext = probe.getContext("2d", { willReadFrequently: true });

const showsMark = (canvas: HTMLCanvasElement) => {
  if (!probeContext || canvas.width === 0 || canvas.height === 0) return false;
  probeContext.clearRect(0, 0, 64, 64);
  probeContext.drawImage(canvas, 0, 0, 64, 64);
  const { data } = probeContext.getImageData(0, 0, 64, 64);
  let opaque = 0;
  for (let i = 3; i < data.length; i += 4) if (data[i] > 128) opaque++;
  return opaque / 4096 >= MARK_MIN_COVERAGE;
};

// Ready on the first frame that contains the mark; fails after
// MARK_TIMEOUT_MS of rendering. rAF stops in a hidden tab, and the capped gap
// keeps time away from counting. While a rebuild hasn't drawn yet the canvas
// isn't read, but the clock runs, so a rebuild that never draws falls back.
const watchForMark = (layer: Layer) => {
  if (layer.frame !== undefined) cancelAnimationFrame(layer.frame);
  let elapsed = 0;
  let last = performance.now();

  const tick = (now: number) => {
    layer.frame = undefined;
    elapsed += Math.min(now - last, 100);
    last = now;
    let marked: boolean;
    try {
      marked = layer.drawing !== false && showsMark(layer.canvas);
    } catch {
      return fail(layer, "readback-failed");
    }
    if (marked) setReady(layer);
    else if (elapsed > MARK_TIMEOUT_MS) fail(layer, "no-mark");
    else layer.frame = requestAnimationFrame(tick);
  };
  layer.frame = requestAnimationFrame(tick);
};

// Shaders only logs a failed SDF request and then draws nothing, so the page
// fetches it first and hands the shader the bytes as a blob URL.
const loadSdf = async () => {
  sdfTimer = window.setTimeout(() => sdfRequest.abort(new Error("sdf-timeout")), SDF_TIMEOUT_MS);
  try {
    const response = await fetch(SDF_URL, { signal: sdfRequest.signal });
    if (!response.ok) throw new Error(`sdf-http-${response.status}`);
    const body = await response.blob();
    // The body can finish after teardown (nothing will draw): no blob URL then.
    if (tornDown) throw new DOMException("SDF no longer needed", "AbortError");
    sdfUrl = URL.createObjectURL(body);
    return sdfUrl;
  } finally {
    clearTimeout(sdfTimer);
  }
};

type Callbacks = { onReady: () => void; onError: (reason: string) => void };

const mount = async (
  layer: Layer,
  create: (callbacks: Callbacks) => Promise<ShaderInstance>,
  onFrame: () => void,
) => {
  let shader: ShaderInstance;
  try {
    shader = await create({
      onReady: () => {
        if (layer.state !== "pending") return;
        layer.drawing = true;
        // Also the first frame after a device-loss rebuild, which starts from
        // the speeds the shader was created with.
        applyMotion(layer);
        onFrame();
      },
      onError: (reason) => {
        if (TERMINAL_REASONS.has(reason)) return fail(layer, reason);
        if (layer.state === "failed") return;
        // Recoverable loss: show the fallback now; the rebuild calls onReady.
        // The logo's readiness clock starts now, so a rebuild that never draws
        // falls back after MARK_TIMEOUT_MS.
        if (layer.frame !== undefined) cancelAnimationFrame(layer.frame);
        if (layer.settle !== undefined) cancelAnimationFrame(layer.settle);
        setState(layer, "pending");
        if (layer === logo) {
          layer.drawing = false;
          watchForMark(layer);
        }
      },
    });
  } catch (error) {
    return fail(layer, error instanceof Error ? error.message : "init-failed");
  }

  // A terminal onError can arrive before createShader resolves (Shaders always
  // reports a failure there); nothing else holds this instance then.
  if (layer.state === "failed") return shader.destroy();
  layer.shader = shader;

  // createShader pins the canvas with inline px sizes; drop them so the CSS
  // sizes keep applying (the library's ResizeObserver follows the canvas).
  layer.canvas.style.removeProperty("width");
  layer.canvas.style.removeProperty("height");

  // Motion or visibility may have changed while the shader was being created.
  applyMotion(layer);
};

const start = async () => {
  if (!logo) return;

  // Without WebGPU, or without a usable adapter, don't download the runtime.
  if (!("gpu" in navigator) || !navigator.gpu) return failAll("unsupported");
  const adapter = await navigator.gpu.requestAdapter().catch(() => null);
  if (!adapter) return failAll("no-adapter");

  const [{ createShader }, sdf] = await Promise.all([import("shaders/js"), loadSdf()]);
  const still = isStill();

  const logoMotion = logo.motion(still)[LOGO_ID];

  await Promise.all([
    mount(
      logo,
      (callbacks) =>
        theme === "light"
          ? createShader(
              logo.canvas,
              {
                components: [
                  {
                    type: "Hologram",
                    id: LOGO_ID,
                    props: {
                      ...PRINTED_LAYERS.hologram,
                      ...logoMotion,
                      shapeType: "svgExtrude3D",
                      shapeSdfUrl: sdf,
                    },
                  },
                  {
                    type: "ChromaticAberration",
                    id: "chromatic-aberration",
                    props: { ...PRINTED_LAYERS.chromaticAberration },
                  },
                ],
              },
              { ...callbacks, disableTelemetry: true, toneMapping: PRINTED_LAYERS.toneMapping },
            )
          : createShader(
              logo.canvas,
              {
                components: [
                  {
                    type: "Chrome",
                    id: LOGO_ID,
                    props: {
                      shapeType: "svg",
                      shape: JSON.stringify({ type: "svg", svgUrl: "/brand/logo.svg" }),
                      shapeSdfUrl: sdf,
                      tint: "#D6F1FF",
                      warmColor: "#FFA94D",
                      coolColor: "#0B96E0",
                      scale: 0.55,
                      bevelWidth: 0.025,
                      curvature: 0.6,
                      softness: 0.61,
                      environment: 0.27,
                      spectral: 0.99,
                      dispersion: 0.22,
                      ...logoMotion,
                    },
                  },
                ],
              },
              { ...callbacks, disableTelemetry: true, toneMapping: "aces" },
            ),
      // The first frames can come before the SDF is on the GPU. After a device
      // loss the check (and its clock) is already running from the rebuild.
      () => {
        if (logo.frame === undefined) watchForMark(logo);
      },
    ),
    background &&
      mount(
        background,
        (callbacks) =>
          createShader(
            background.canvas,
            {
              components: [
                {
                  type: "Satin",
                  id: SATIN_ID,
                  props: {
                    color: "#181A1B",
                    highlightColor: "#4F5054",
                    anisotropy: 0.21,
                    bloom: 0.28,
                    breeze: 0.53,
                    fiberAngle: 145,
                    fill: 0.74,
                    foldCount: 5,
                    foldDepth: 0.48,
                    foldDirection: 198,
                    foldWidth: 0.3,
                    gloss: 0.6,
                    lightAngle: 290,
                    pinning: 0,
                    sheen: 0.32,
                    weave: 0.28,
                    ...background.motion(still)[SATIN_ID],
                  },
                },
                {
                  type: "ZoomBlur",
                  id: "zoom-blur",
                  props: { dispersion: 0.5, focus: 0.7, intensity: 42 },
                },
              ],
            },
            { ...callbacks, disableTelemetry: true, toneMapping: "neutral" },
          ),
        () => setReady(background),
      ),
  ]);
};

start().catch((error) => failAll(error instanceof Error ? error.message : "start-failed"));
