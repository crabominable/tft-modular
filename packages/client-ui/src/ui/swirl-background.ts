/**
 * Animated swirl/vortex background rendered on a fullscreen <canvas> via WebGL.
 *
 * Inspired by liquid-marble / paint-vortex effects (see Pokermon-style backgrounds).
 * The fragment shader produces a continuously animated turbulence field using layered
 * sin/cos warping, giving the illusion of swirling paint or liquid.
 *
 * Performance notes:
 * - Uses a single fullscreen triangle (no geometry), all work in the fragment shader.
 * - Pauses automatically when the document is hidden (Page Visibility API).
 * - Skips animation entirely when the user prefers reduced motion.
 * - Renders at half-resolution by default and scales up via CSS for 60 fps on mid-range GPUs.
 */

// ---------------------------------------------------------------------------
// Vertex shader — single fullscreen triangle trick
// ---------------------------------------------------------------------------
const VERT = /* glsl */ `
attribute vec2 a_position;
void main() {
  gl_Position = vec4(a_position, 0.0, 1.0);
}
`;

// ---------------------------------------------------------------------------
// Fragment shader — layered turbulence with swirl distortion
// ---------------------------------------------------------------------------
const FRAG = /* glsl */ `
precision mediump float;

uniform float u_time;
uniform vec2  u_resolution;
uniform vec3  u_color_a;  // primary swirl colour
uniform vec3  u_color_b;  // secondary swirl colour
uniform vec3  u_color_c;  // deep / shadow colour

/* Simple pseudo-random hash for noise generation. */
float hash(vec2 p) {
  return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

/* Smooth noise from bilinear interpolation of hashed grid. */
float noise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  f = f * f * (3.0 - 2.0 * f); // smoothstep
  float a = hash(i);
  float b = hash(i + vec2(1.0, 0.0));
  float c = hash(i + vec2(0.0, 1.0));
  float d = hash(i + vec2(1.0, 1.0));
  return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
}

/* Fractional Brownian Motion — 5 octaves for rich detail. */
float fbm(vec2 p) {
  float v = 0.0;
  float a = 0.5;
  mat2 rot = mat2(cos(0.5), sin(0.5), -sin(0.5), cos(0.5));
  for (int i = 0; i < 5; i++) {
    v += a * noise(p);
    p = rot * p * 2.0;
    a *= 0.5;
  }
  return v;
}

void main() {
  vec2 uv = gl_FragCoord.xy / u_resolution;
  float aspect = u_resolution.x / u_resolution.y;
  uv.x *= aspect;

  float t = u_time * 0.18; // gentle rotation, lively enough to read as liquid

  // --- Domain warping layers (create the marbling) ---
  vec2 p = uv * 3.0;

  // First warp
  float n1 = fbm(p + vec2(t * 0.7, t * 0.3));
  vec2 q = vec2(
    fbm(p + vec2(0.0, 0.0) + n1 * 1.2),
    fbm(p + vec2(5.2, 1.3) + n1 * 1.2)
  );

  // Second warp (gives the deep swirl)
  float n2 = fbm(p + q * 4.0 + vec2(t * 0.5, t * 0.2));
  vec2 r = vec2(
    fbm(p + q * 4.0 + vec2(1.7, 9.2) + n2 * 0.8),
    fbm(p + q * 4.0 + vec2(8.3, 2.8) + n2 * 0.8)
  );

  float f = fbm(p + r * 4.0 + vec2(t * 0.15, -t * 0.3));

  // --- Colour mixing — high contrast: bright ink ridges over deep void ---
  vec3 color = mix(u_color_b, u_color_a, smoothstep(0.25, 0.75, f));
  color = mix(color, u_color_c, smoothstep(0.30, 0.75, length(q)));
  color = mix(color, u_color_a * 1.5, smoothstep(0.45, 0.85, dot(r, r) * 0.5));

  // Subtle vignette
  vec2 center = (gl_FragCoord.xy / u_resolution) - 0.5;
  float vignette = 1.0 - dot(center, center) * 1.2;
  color *= vignette;

  gl_FragColor = vec4(color, 1.0);
}
`;

// ---------------------------------------------------------------------------
// Colour presets — mapped to ABU palette tokens
// ---------------------------------------------------------------------------
export interface SwirlPalette {
  /** Primary swirl colour [r, g, b] in 0-1 range. */
  a: [number, number, number];
  /** Secondary swirl colour. */
  b: [number, number, number];
  /** Deep / shadow colour. */
  c: [number, number, number];
}

/** ABU portal-blue theme (default in-match). */
export const PALETTE_PORTAL: SwirlPalette = {
  a: [0.32, 0.58, 0.98],  // bright blue
  b: [0.10, 0.30, 0.72],  // mid blue
  c: [0.03, 0.06, 0.14],  // deep void
};

/** ABU gold/amber theme (could be used for title screens or special events). */
export const PALETTE_GOLD: SwirlPalette = {
  a: [0.96, 0.76, 0.35],  // gold
  b: [0.72, 0.42, 0.12],  // amber
  c: [0.12, 0.06, 0.02],  // deep brown
};

/** ABU violet theme. */
export const PALETTE_VIOLET: SwirlPalette = {
  a: [0.55, 0.40, 0.95],
  b: [0.30, 0.15, 0.65],
  c: [0.06, 0.03, 0.16],
};

/** ABU life/green theme. */
export const PALETTE_LIFE: SwirlPalette = {
  a: [0.20, 0.72, 0.55],
  b: [0.08, 0.42, 0.35],
  c: [0.02, 0.10, 0.08],
};

// ---------------------------------------------------------------------------
// WebGL helpers
// ---------------------------------------------------------------------------
function compileShader(gl: WebGLRenderingContext, type: number, source: string): WebGLShader {
  const shader = gl.createShader(type);
  if (!shader) throw new Error("WebGL shader creation failed");
  gl.shaderSource(shader, source);
  gl.compileShader(shader);
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    const info = gl.getShaderInfoLog(shader);
    gl.deleteShader(shader);
    throw new Error(`Shader compile error: ${info}`);
  }
  return shader;
}

function createProgram(gl: WebGLRenderingContext, vert: string, frag: string): WebGLProgram {
  const vs = compileShader(gl, gl.VERTEX_SHADER, vert);
  const fs = compileShader(gl, gl.FRAGMENT_SHADER, frag);
  const program = gl.createProgram();
  if (!program) throw new Error("WebGL program creation failed");
  gl.attachShader(program, vs);
  gl.attachShader(program, fs);
  gl.linkProgram(program);
  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    const info = gl.getProgramInfoLog(program);
    gl.deleteProgram(program);
    throw new Error(`Program link error: ${info}`);
  }
  return program;
}

// ---------------------------------------------------------------------------
// SwirlBackground class
// ---------------------------------------------------------------------------
export class SwirlBackground {
  private readonly canvas: HTMLCanvasElement;
  private readonly gl: WebGLRenderingContext;
  private readonly program: WebGLProgram;
  private readonly uTime: WebGLUniformLocation | null;
  private readonly uResolution: WebGLUniformLocation | null;
  private readonly uColorA: WebGLUniformLocation | null;
  private readonly uColorB: WebGLUniformLocation | null;
  private readonly uColorC: WebGLUniformLocation | null;
  private animationId = 0;
  private startTime = 0;
  private disposed = false;
  private readonly container: HTMLElement;
  private palette: SwirlPalette;
  private resolutionScale: number;
  private readonly visibilityHandler: () => void;
  private readonly resizeObserver: ResizeObserver;

  /**
   * Creates a swirl background canvas and attaches it to the given container.
   *
   * @param container The parent element that the canvas will be prepended to.
   * @param palette   Colour palette for the swirl.
   * @param resolutionScale Fraction of CSS pixel resolution to render at (0.5 = half res). Lower = faster.
   */
  constructor(
    container: HTMLElement,
    palette: SwirlPalette = PALETTE_PORTAL,
    resolutionScale = 0.5,
  ) {
    this.container = container;
    this.palette = palette;
    this.resolutionScale = resolutionScale;

    // Create canvas
    const doc = container.ownerDocument;
    this.canvas = doc.createElement("canvas");
    this.canvas.className = "swirl-bg-canvas";
    this.canvas.setAttribute("aria-hidden", "true");
    container.prepend(this.canvas);

    // Init WebGL
    const gl = this.canvas.getContext("webgl", {
      alpha: false,
      antialias: false,
      depth: false,
      stencil: false,
      preserveDrawingBuffer: false,
      powerPreference: "low-power",
    });
    if (!gl) throw new Error("WebGL not available");
    this.gl = gl;

    // Compile program
    this.program = createProgram(gl, VERT, FRAG);
    gl.useProgram(this.program);

    // Uniform locations
    this.uTime = gl.getUniformLocation(this.program, "u_time");
    this.uResolution = gl.getUniformLocation(this.program, "u_resolution");
    this.uColorA = gl.getUniformLocation(this.program, "u_color_a");
    this.uColorB = gl.getUniformLocation(this.program, "u_color_b");
    this.uColorC = gl.getUniformLocation(this.program, "u_color_c");

    // Fullscreen triangle (covers clip space with a single triangle)
    const buffer = gl.createBuffer();
    gl.bindBuffer(gl.ARRAY_BUFFER, buffer);
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 3, -1, -1, 3]), gl.STATIC_DRAW);
    const aPos = gl.getAttribLocation(this.program, "a_position");
    gl.enableVertexAttribArray(aPos);
    gl.vertexAttribPointer(aPos, 2, gl.FLOAT, false, 0, 0);

    // Apply palette
    this.applyPalette();

    // Resize handling
    this.resizeObserver = new ResizeObserver(() => this.resize());
    this.resizeObserver.observe(container);
    this.resize();

    // Visibility handling — pause when tab is hidden
    this.visibilityHandler = (): void => {
      if (doc.hidden) {
        this.pause();
      } else if (!this.disposed) {
        this.play();
      }
    };
    doc.addEventListener("visibilitychange", this.visibilityHandler);

    // Start
    this.startTime = performance.now() / 1000;
    this.play();
  }

  /** Change the swirl palette at runtime. */
  setPalette(palette: SwirlPalette): void {
    this.palette = palette;
    this.applyPalette();
  }

  /** Pause animation (e.g. when reduced motion is preferred). */
  pause(): void {
    if (this.animationId) {
      cancelAnimationFrame(this.animationId);
      this.animationId = 0;
    }
  }

  /** Resume animation. */
  play(): void {
    if (this.animationId || this.disposed) return;
    const loop = (): void => {
      if (this.disposed) return;
      this.frame();
      this.animationId = requestAnimationFrame(loop);
    };
    this.animationId = requestAnimationFrame(loop);
  }

  /** Permanently tear down: remove canvas, stop animation, release GL resources. */
  dispose(): void {
    this.disposed = true;
    this.pause();
    this.resizeObserver.disconnect();
    this.canvas.ownerDocument.removeEventListener("visibilitychange", this.visibilityHandler);
    this.gl.deleteProgram(this.program);
    this.canvas.remove();
  }

  // -- internals --

  private applyPalette(): void {
    const { gl } = this;
    gl.useProgram(this.program);
    if (this.uColorA) gl.uniform3fv(this.uColorA, this.palette.a);
    if (this.uColorB) gl.uniform3fv(this.uColorB, this.palette.b);
    if (this.uColorC) gl.uniform3fv(this.uColorC, this.palette.c);
  }

  private resize(): void {
    const rect = this.container.getBoundingClientRect();
    const dpr = Math.min(window.devicePixelRatio ?? 1, 2);
    const w = Math.round(rect.width * dpr * this.resolutionScale);
    const h = Math.round(rect.height * dpr * this.resolutionScale);
    if (this.canvas.width !== w || this.canvas.height !== h) {
      this.canvas.width = w;
      this.canvas.height = h;
      this.gl.viewport(0, 0, w, h);
    }
  }

  private frame(): void {
    const { gl } = this;
    const t = performance.now() / 1000 - this.startTime;
    gl.useProgram(this.program);
    if (this.uTime) gl.uniform1f(this.uTime, t);
    if (this.uResolution) gl.uniform2f(this.uResolution, this.canvas.width, this.canvas.height);
    gl.drawArrays(gl.TRIANGLES, 0, 3);
  }
}

/**
 * Helper: creates a SwirlBackground, automatically honouring reduced-motion.
 * Returns a dispose function, or null if the feature couldn't be initialised.
 */
export function mountSwirlBackground(
  container: HTMLElement,
  palette?: SwirlPalette,
  options?: { reducedMotion?: boolean; resolutionScale?: number },
): SwirlBackground | null {
  // Honour reduced-motion preference
  if (options?.reducedMotion) return null;
  if (typeof window !== "undefined" && window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return null;

  try {
    return new SwirlBackground(container, palette, options?.resolutionScale);
  } catch {
    // WebGL not available or shader compile failed — degrade gracefully
    return null;
  }
}
