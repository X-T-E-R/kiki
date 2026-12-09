import type { HarnessHeroMode } from './homeE4Data'

export interface OpticalPointerState {
  x: number
  y: number
  active: boolean
}

export interface OpticalFieldEngine {
  setMode: (mode: HarnessHeroMode) => void
  setReducedMotion: (reduced: boolean) => void
  dispose: () => void
}

const VERTEX_SHADER_300 = `#version 300 es
in vec2 aPosition;
out vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`

const VERTEX_SHADER_100 = `
attribute vec2 aPosition;
varying vec2 vUv;
void main() {
  vUv = aPosition * 0.5 + 0.5;
  gl_Position = vec4(aPosition, 0.0, 1.0);
}
`

// Open-air borderless panoramic borosilicate lens (21-flute cylindrical dispersion).
// Exact #F6F5F0 sRGB clear match + 4-edge feathered vignette -> zero visible canvas rectangle.
const FRAGMENT_BODY = `
uniform vec2 uResolution;
uniform float uTime;
uniform vec2 uPointer;
uniform float uPointerActive;
uniform vec3 uModeWeights;

const vec3 PAPER_EXACT  = vec3(246.0 / 255.0, 245.0 / 255.0, 240.0 / 255.0);
const vec3 CELL_FILL    = vec3(0.9294, 0.9216, 0.8902);
const vec3 INK_DARK     = vec3(0.0784, 0.0784, 0.0745);
const vec3 INK_STONE    = vec3(0.4157, 0.4000, 0.3647);
const vec3 VERMILION    = vec3(0.8745, 0.2039, 0.0863);

mat2 transpose2(mat2 m) {
  return mat2(m[0][0], m[1][0], m[0][1], m[1][1]);
}

float roundVal(float x) {
  return floor(x + 0.5);
}

float hash21(vec2 p) {
  p = fract(p * vec2(127.1, 311.7));
  p += dot(p, p + 34.23);
  return fract(p.x * p.y);
}

float sdRoundedBox(vec2 p, vec2 b, float r) {
  vec2 q = abs(p) - b + r;
  return min(max(q.x, q.y), 0.0) + length(max(q, 0.0)) - r;
}

float openAirMask(vec2 uvNorm) {
  float mx = smoothstep(0.03, 0.17, uvNorm.x) * smoothstep(0.97, 0.83, uvNorm.x);
  float my = smoothstep(0.04, 0.20, uvNorm.y) * smoothstep(0.96, 0.80, uvNorm.y);
  vec2 centered = (uvNorm - 0.5) * vec2(1.92, 1.88);
  float radial = 1.0 - smoothstep(0.72, 1.08, length(centered));
  return clamp(mx * my * (0.45 + 0.55 * radial), 0.0, 1.0);
}

vec3 sampleHarnessField(vec2 p, float aspect, float t, float px) {
  vec2 uvNorm = p / vec2(aspect, 1.0) + 0.5;
  float fieldFade = openAirMask(uvNorm);

  vec3 col = PAPER_EXACT;
  if (fieldFade <= 0.001) {
    return col;
  }

  float grain = (hash21(floor(p * uResolution.y * 0.5)) - 0.5) * 0.0055 * fieldFade;
  col += grain;

  float cellPitch = 0.078;
  vec2 gridCoord = p / cellPitch;
  vec2 cellId = floor(gridCoord + 0.5);
  vec2 cellLocal = (gridCoord - cellId) * cellPitch;

  vec2 maxCells = vec2(max(6.0, floor(aspect * 0.43 / cellPitch)), 4.0);
  float inMatrix = step(abs(cellId.x), maxCells.x) * step(abs(cellId.y), maxCells.y);

  float railY0 = abs(p.y - 2.0 * cellPitch);
  float railY1 = abs(p.y);
  float railY2 = abs(p.y + 2.0 * cellPitch);
  float rails = min(min(railY0, railY1), railY2);
  float hRailMask =
    (1.0 - smoothstep(0.0, px * 1.05, rails)) *
    smoothstep((maxCells.x + 0.5) * cellPitch, (maxCells.x - 2.5) * cellPitch, abs(p.x));
  float vSpineMask =
    (1.0 - smoothstep(0.0, px * 1.15, abs(p.x - 3.0 * cellPitch))) *
    step(abs(p.y), 2.1 * cellPitch);
  col = mix(
    col,
    INK_DARK,
    ((hRailMask * 0.11 + vSpineMask * 0.15) * uModeWeights.x + hRailMask * 0.025) * fieldFade
  );

  if (inMatrix > 0.5) {
    float cellHalf = cellPitch * 0.148;
    float dSquare = sdRoundedBox(cellLocal, vec2(cellHalf), cellHalf * 0.22);
    float squareFill = 1.0 - smoothstep(-px * 0.55, px * 0.85, dSquare);
    float squareStroke = (1.0 - smoothstep(0.0, px * 1.05, abs(dSquare))) * 0.52;
    float centerPin = 1.0 - smoothstep(0.0, px * 1.1, length(cellLocal) - px * 0.8);

    col = mix(col, CELL_FILL, squareFill * 0.78 * fieldFade);
    col = mix(col, INK_STONE, (squareStroke * 0.28 + centerPin * 0.16) * fieldFade);

    float lane0 = step(abs(cellId.y - 2.0), 0.1);
    float lane1 = step(abs(cellId.y), 0.1);
    float lane2 = step(abs(cellId.y + 2.0), 0.1);
    float onLane = max(max(lane0, lane1), lane2);

    float spanX = maxCells.x * 2.0 + 2.0;
    float headA = mod(t * 2.25 + 4.2, spanX) - maxCells.x - 1.0;
    float headB = mod(t * 1.78 + 13.0, spanX) - maxCells.x - 1.0;
    float headC = mod(t * 2.02 + 21.5, spanX) - maxCells.x - 1.0;

    float tailA = lane0 * step(cellId.x, headA + 0.2) * exp(-max(headA - cellId.x, 0.0) * 0.50);
    float tailB = lane1 * step(cellId.x, headB + 0.2) * exp(-max(headB - cellId.x, 0.0) * 0.50);
    float tailC = lane2 * step(cellId.x, headC + 0.2) * exp(-max(headC - cellId.x, 0.0) * 0.50);
    float waveHarmonic = smoothstep(0.76, 0.98, sin(cellId.x * 0.50 - t * 1.50 + cellId.y * 0.85)) * onLane;

    float busSpine = step(abs(cellId.x - 3.0), 0.1) * step(abs(cellId.y), 2.1);
    float busNodes = busSpine * onLane;

    float ink0 = clamp(
      max(max(tailA, tailB), tailC) * 0.88 + waveHarmonic * 0.62 + busSpine * 0.44 + busNodes * 0.46,
      0.0,
      1.0
    );
    float verm0 =
      lane0 * (1.0 - smoothstep(0.15, 0.85, abs(cellId.x - roundVal(headA)))) +
      lane1 * (1.0 - smoothstep(0.15, 0.85, abs(cellId.x - roundVal(headB)))) +
      lane2 * (1.0 - smoothstep(0.15, 0.85, abs(cellId.x - roundVal(headC)))) +
      step(length(cellId - vec2(3.0, 0.0)), 0.4) * (0.58 + 0.42 * sin(t * 2.5));

    vec2 dT = abs(cellId - vec2(-9.0, 0.0));
    vec2 dD = abs(cellId - vec2(0.5, 0.0));
    vec2 dM = abs(cellId - vec2(9.5, 0.0));

    float clusterT = step(dT.x, 2.6) * step(dT.y, 1.6);
    float clusterD = step(dD.x, 4.1) * step(dD.y, 2.6);
    float clusterM = step(dM.x, 1.6) * step(dM.y, 2.6);
    float inAnySurface = clamp(clusterT + clusterD + clusterM, 0.0, 1.0);

    float scanX = mod(t * 2.7, spanX) - maxCells.x - 1.0;
    float scanSweep = exp(-abs(cellId.x - scanX) * 0.88) * inAnySurface;

    float surfaceRows =
      clusterT * step(abs(cellId.y), 0.1) * 0.44 +
      clusterD * step(abs(abs(cellId.y) - 1.0), 0.1) * 0.42 +
      clusterM * step(abs(cellId.y + 1.0), 0.1) * 0.46;

    float tapTargets =
      step(length(cellId - vec2(-9.0, 0.0)), 0.45) +
      step(length(cellId - vec2(1.0, 0.0)), 0.45) +
      step(length(cellId - vec2(9.5, -1.0)), 0.45);

    float ink1 = clamp(inAnySurface * 0.22 + surfaceRows + scanSweep * 0.82, 0.0, 1.0);
    float verm1 = clamp(tapTargets * (0.78 + 0.22 * sin(t * 3.1)), 0.0, 1.0);

    float onStrataRow =
      step(abs(cellId.y - 3.0), 0.1) +
      step(abs(cellId.y - 1.0), 0.1) +
      step(abs(cellId.y + 1.0), 0.1) +
      step(abs(cellId.y + 3.0), 0.1);

    float segLeft  = step(-13.0, cellId.x) * step(cellId.x, -6.0 - mod(abs(cellId.y), 3.0));
    float segMid   = step(-3.0, cellId.x)  * step(cellId.x, 4.0 - mod(cellId.y + 4.0, 3.0));
    float segRight = step(7.0, cellId.x)   * step(cellId.x, 12.0 - mod(abs(cellId.y - 1.0), 3.0));
    float inStrata = onStrataRow * clamp(segLeft + segMid + segRight, 0.0, 1.0);

    float readWave = 0.58 + 0.42 * sin(cellId.x * 0.36 - t * 1.12 + cellId.y * 0.7);
    float ink2 = inStrata * smoothstep(0.32, 0.92, readWave) * 0.84;

    float strataHeads =
      onStrataRow * (
        step(abs(cellId.x + 13.0), 0.1) * step(abs(cellId.y - 1.0), 0.1) +
        step(abs(cellId.x + 3.0), 0.1) * step(abs(cellId.y - 3.0), 0.1) +
        step(abs(cellId.x - 7.0), 0.1) * step(abs(cellId.y + 1.0), 0.1)
      );
    float verm2 = clamp(strataHeads * 0.94, 0.0, 1.0);

    float inkAmt = uModeWeights.x * ink0 + uModeWeights.y * ink1 + uModeWeights.z * ink2;
    float vermAmt = clamp(uModeWeights.x * verm0 + uModeWeights.y * verm1 + uModeWeights.z * verm2, 0.0, 1.0);

    vec2 pointerP = (uPointer - 0.5) * vec2(aspect, 1.0);
    float pDist = length(p - pointerP);
    float hoverLift = exp(-pDist * 5.6) * uPointerActive * 0.34;

    float activeSquare =
      1.0 - smoothstep(-px * 0.55, px * 0.85, sdRoundedBox(cellLocal, vec2(cellHalf * 1.15), cellHalf * 0.16));
    col = mix(col, INK_DARK, activeSquare * clamp(inkAmt + hoverLift, 0.0, 0.92) * fieldFade);
    col = mix(col, VERMILION, activeSquare * vermAmt * fieldFade);
  }

  return col;
}

vec4 renderOpticalLens() {
  float aspect = uResolution.x / max(uResolution.y, 1.0);
  float px = 1.0 / max(uResolution.y, 1.0);
  vec2 p = (vUv - 0.5) * vec2(aspect, 1.0);

  vec2 pointerOffset = (uPointer - 0.5) * vec2(aspect * 0.19, 0.15) * uPointerActive;
  vec2 modeOffset =
    uModeWeights.x * vec2(-0.04 * min(aspect / 3.0, 1.0), 0.004) +
    uModeWeights.y * vec2(0.14 * min(aspect / 3.0, 1.0), 0.008) +
    uModeWeights.z * vec2(0.000, -0.004);

  vec2 lensCenter = modeOffset + pointerOffset;
  float tiltAngle =
    uModeWeights.x * -0.036 +
    uModeWeights.y * 0.026 +
    uModeWeights.z * 0.000 +
    (uPointer.x - 0.5) * 0.032 * uPointerActive;

  float cs = cos(tiltAngle);
  float sn = sin(tiltAngle);
  mat2 rot = mat2(cs, -sn, sn, cs);

  vec2 lp = rot * (p - lensCenter);
  vec2 lensHalf = vec2(clamp(aspect * 0.242, 0.42, 0.78), 0.312);
  float lensRadius = 0.028;
  float dLens = sdRoundedBox(lp, lensHalf, lensRadius);

  vec3 bg = sampleHarnessField(p, aspect, uTime, px);

  vec2 shadowP = rot * (p - lensCenter - vec2(0.020, -0.030));
  float dShadow = sdRoundedBox(shadowP, lensHalf * 1.004, lensRadius);
  float contactShadow = 1.0 - smoothstep(-0.004, 0.022, dShadow);
  float softUmbra = 1.0 - smoothstep(-0.012, 0.076, dShadow);

  float flutePitch = 0.054;
  float shadowFluteWave = 0.58 + 0.42 * cos((shadowP.x / flutePitch) * 6.2831853);
  float causticRibbon =
    exp(-abs(dShadow - 0.009) * 86.0) *
    smoothstep(lensHalf.x * 1.02, lensHalf.x * 0.12, abs(shadowP.x)) *
    step(shadowP.y, -lensHalf.y * 0.35);
  float rightCaustic =
    exp(-abs(dShadow - 0.008) * 94.0) *
    smoothstep(lensHalf.y * 1.0, lensHalf.y * 0.1, abs(shadowP.y)) *
    step(lensHalf.x * 0.45, shadowP.x);

  bg = mix(bg, bg * vec3(0.934, 0.926, 0.904), softUmbra * 0.54);
  bg = mix(bg, bg * vec3(0.896, 0.886, 0.860), contactShadow * 0.32);
  bg += vec3(0.044, 0.040, 0.030) * (causticRibbon * shadowFluteWave + rightCaustic * 0.62);
  bg += VERMILION * 0.016 * causticRibbon * smoothstep(0.75, 1.0, shadowFluteWave);

  float glassMask = 1.0 - smoothstep(-px * 1.15, px * 1.15, dLens);
  if (glassMask > 0.001) {
    float fluteAngle = (lp.x / flutePitch) * 6.2831853;
    float fluteSlopeX = cos(fluteAngle);
    float fluteCrest  = 0.5 + 0.5 * sin(fluteAngle);
    float fluteValley = 1.0 - fluteCrest;

    float bevelWidth = 0.030;
    float edgeDist = clamp(-dLens / bevelWidth, 0.0, 1.0);
    vec2 edgeGrad = normalize(
      vec2(
        sdRoundedBox(lp + vec2(0.002, 0.0), lensHalf, lensRadius) - sdRoundedBox(lp - vec2(0.002, 0.0), lensHalf, lensRadius),
        sdRoundedBox(lp + vec2(0.0, 0.002), lensHalf, lensRadius) - sdRoundedBox(lp - vec2(0.0, 0.002), lensHalf, lensRadius)
      ) + 1e-5
    );
    float bevelFactor = pow(1.0 - edgeDist, 2.35);

    vec3 N = normalize(vec3(
      fluteSlopeX * 0.36 * smoothstep(0.0, 0.35, edgeDist) + edgeGrad.x * bevelFactor * 0.72,
      edgeGrad.y * bevelFactor * 0.72 + sin(lp.y * 6.5) * 0.022,
      1.0
    ));

    mat2 invRot = transpose2(rot);
    vec2 refractBase = (invRot * N.xy) * 0.036;
    vec2 lensMagnify = (p - lensCenter) * vec2(-0.042, -0.072);
    vec2 dispersion = invRot * vec2(
      fluteSlopeX * 0.0028 + edgeGrad.x * bevelFactor * 0.0048,
      edgeGrad.y * bevelFactor * 0.0026
    );

    vec2 sampleCenter = p + refractBase + lensMagnify;
    float rCh = sampleHarnessField(sampleCenter + dispersion, aspect, uTime, px).r;
    float gCh = sampleHarnessField(sampleCenter, aspect, uTime, px).g;
    float bCh = sampleHarnessField(sampleCenter - dispersion, aspect, uTime, px).b;
    vec3 refracted = vec3(rCh, gCh, bCh);

    vec3 L1 = normalize(vec3(-0.48, 0.70, 0.74));
    vec3 L2 = normalize(vec3(0.55, -0.35, 0.76));
    vec3 V  = vec3(0.0, 0.0, 1.0);
    float specPrimary = pow(max(dot(N, normalize(L1 + V)), 0.0), 42.0);
    float specFill    = pow(max(dot(N, normalize(L2 + V)), 0.0), 26.0);

    vec2 pointerLocal = rot * ((uPointer - 0.5) * vec2(aspect, 1.0) - lensCenter);
    float pointerGlint = exp(-abs(lp.x - pointerLocal.x) * 4.2) * (0.28 + 0.72 * uPointerActive);

    float fluteRelief = (fluteCrest - 0.5) * 0.052 - pow(fluteValley, 3.6) * 0.022;
    float skySheen = smoothstep(-0.35, 0.45, lp.y - lp.x * 0.28) * 0.026;
    vec3 glassCol = mix(refracted, vec3(0.996, 0.994, 0.988), 0.050 + fluteCrest * 0.032 + skySheen);
    glassCol += vec3(fluteRelief * 0.84, fluteRelief * 0.88, fluteRelief * 0.94);

    glassCol += vec3(1.0, 0.998, 0.994) * specPrimary * (0.40 + 0.24 * pointerGlint);
    glassCol += vec3(0.99, 0.98, 0.96) * specFill * 0.12;

    float outerRim = 1.0 - smoothstep(0.0, px * 1.9, abs(dLens + px * 0.7));
    float innerBevelLine = 1.0 - smoothstep(0.0, px * 1.3, abs(dLens + bevelWidth * 0.68));
    float topLeftLight = smoothstep(-0.15, 0.85, dot(edgeGrad, normalize(vec2(-0.72, 0.69))));
    float botRightDepth = smoothstep(-0.15, 0.85, dot(edgeGrad, normalize(vec2(0.72, -0.69))));

    glassCol = mix(glassCol, vec3(1.0, 0.999, 0.996), bevelFactor * topLeftLight * 0.70);
    glassCol = mix(glassCol, INK_DARK, bevelFactor * botRightDepth * 0.22);
    glassCol = mix(glassCol, mix(vec3(1.0), INK_STONE, 0.45), innerBevelLine * 0.20);
    glassCol = mix(glassCol, mix(vec3(1.0), INK_STONE, botRightDepth * 0.84), outerRim * 0.74);

    float inVernierSpan = step(abs(lp.x), lensHalf.x - 0.055);
    float vernierMod = abs(fract(lp.x / (flutePitch * 2.0) + 0.5) - 0.5) * (flutePitch * 2.0);
    float vernierX = 1.0 - smoothstep(0.0, px * 1.05, vernierMod);
    float vernierY = step(abs(lp.y - (lensHalf.y - 0.026)), 0.0085);
    float zeroTick = (1.0 - smoothstep(0.0, px * 1.25, abs(lp.x))) * step(abs(lp.y - (lensHalf.y - 0.029)), 0.013);

    glassCol = mix(glassCol, INK_DARK, vernierX * vernierY * inVernierSpan * 0.16);
    glassCol = mix(glassCol, VERMILION, zeroTick * 0.72);

    bg = mix(bg, glassCol, glassMask);
  }

  float outerGuard =
    smoothstep(0.0, 0.035, vUv.x) * smoothstep(1.0, 0.965, vUv.x) *
    smoothstep(0.0, 0.055, vUv.y) * smoothstep(1.0, 0.945, vUv.y);
  vec3 finalCol = mix(PAPER_EXACT, bg, outerGuard);
  return vec4(finalCol, 1.0);
}
`

const FRAGMENT_SHADER_300 = `#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;
${FRAGMENT_BODY}
void main() {
  fragColor = renderOpticalLens();
}
`

const FRAGMENT_SHADER_100 = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif
varying vec2 vUv;
${FRAGMENT_BODY}
void main() {
  gl_FragColor = renderOpticalLens();
}
`

function compileShader(
  gl: WebGLRenderingContext | WebGL2RenderingContext,
  type: number,
  source: string,
): WebGLShader | null {
  const shader = gl.createShader(type)
  if (!shader) return null
  gl.shaderSource(shader, source)
  gl.compileShader(shader)
  if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
    gl.deleteShader(shader)
    return null
  }
  return shader
}

export function mountOpticalFieldEngine(
  canvas: HTMLCanvasElement,
  host: HTMLElement,
  pointer: OpticalPointerState,
  initialMode: HarnessHeroMode,
  initialReducedMotion: boolean,
  onContextLost: () => void,
): OpticalFieldEngine | null {
  if (typeof window === 'undefined') return null

  const ctxAttrs: WebGLContextAttributes = {
    antialias: true,
    alpha: false,
    depth: false,
    stencil: false,
    powerPreference: 'high-performance',
    preserveDrawingBuffer: false,
  }

  let isWebGL2 = true
  let gl: WebGL2RenderingContext | WebGLRenderingContext | null = canvas.getContext('webgl2', ctxAttrs)
  if (!gl) {
    isWebGL2 = false
    gl = canvas.getContext('webgl', ctxAttrs)
  }
  if (!gl) return null

  const vert = compileShader(gl, gl.VERTEX_SHADER, isWebGL2 ? VERTEX_SHADER_300 : VERTEX_SHADER_100)
  const frag = compileShader(gl, gl.FRAGMENT_SHADER, isWebGL2 ? FRAGMENT_SHADER_300 : FRAGMENT_SHADER_100)
  if (!vert || !frag) {
    if (vert) gl.deleteShader(vert)
    if (frag) gl.deleteShader(frag)
    return null
  }

  const program = gl.createProgram()
  if (!program) {
    gl.deleteShader(vert)
    gl.deleteShader(frag)
    return null
  }

  gl.attachShader(program, vert)
  gl.attachShader(program, frag)
  gl.linkProgram(program)
  gl.deleteShader(vert)
  gl.deleteShader(frag)

  if (!gl.getProgramParameter(program, gl.LINK_STATUS)) {
    gl.deleteProgram(program)
    return null
  }

  const buffer = gl.createBuffer()
  if (!buffer) {
    gl.deleteProgram(program)
    return null
  }

  gl.bindBuffer(gl.ARRAY_BUFFER, buffer)
  gl.bufferData(
    gl.ARRAY_BUFFER,
    new Float32Array([-1, -1, 1, -1, -1, 1, -1, 1, 1, -1, 1, 1]),
    gl.STATIC_DRAW,
  )

  const aPosition = gl.getAttribLocation(program, 'aPosition')
  const uResolution = gl.getUniformLocation(program, 'uResolution')
  const uTime = gl.getUniformLocation(program, 'uTime')
  const uPointer = gl.getUniformLocation(program, 'uPointer')
  const uPointerActive = gl.getUniformLocation(program, 'uPointerActive')
  const uModeWeights = gl.getUniformLocation(program, 'uModeWeights')

  gl.useProgram(program)
  gl.enableVertexAttribArray(aPosition)
  gl.vertexAttribPointer(aPosition, 2, gl.FLOAT, false, 0, 0)
  gl.clearColor(246 / 255, 245 / 255, 240 / 255, 1)

  let mode: HarnessHeroMode = initialMode
  let reducedMotion = initialReducedMotion
  let inView = true
  let disposed = false
  let rafId = 0

  const modeWeights = [mode === 0 ? 1 : 0, mode === 1 ? 1 : 0, mode === 2 ? 1 : 0]
  const smoothPointer = [0.54, 0.52]
  let smoothActive = 0.22
  let elapsed = 0
  let lastNow = performance.now()

  const syncSize = () => {
    const rect = host.getBoundingClientRect()
    const isMobile = rect.width < 768
    const dpr = Math.min(window.devicePixelRatio || 1, isMobile ? 1.35 : 1.75)
    let width = Math.max(1, Math.round(rect.width * dpr))
    let height = Math.max(1, Math.round(rect.height * dpr))
    if (!isMobile && width > 2200) {
      const scale = 2200 / width
      width = 2200
      height = Math.max(1, Math.round(height * scale))
    }
    if (canvas.width !== width || canvas.height !== height) {
      canvas.width = width
      canvas.height = height
    }
    gl!.viewport(0, 0, canvas.width, canvas.height)
  }

  const drawFrame = (dt: number) => {
    if (disposed || !gl) return
    const targetX = mode === 0 ? 1 : 0
    const targetY = mode === 1 ? 1 : 0
    const targetZ = mode === 2 ? 1 : 0

    let timeVal = 3.6
    if (reducedMotion) {
      modeWeights[0] = targetX
      modeWeights[1] = targetY
      modeWeights[2] = targetZ
      smoothPointer[0] = 0.54
      smoothPointer[1] = 0.52
      smoothActive = 0.16
    } else {
      const lerpRate = 1 - Math.exp(-Math.min(dt, 0.05) * 6.8)
      modeWeights[0] += (targetX - modeWeights[0]) * lerpRate
      modeWeights[1] += (targetY - modeWeights[1]) * lerpRate
      modeWeights[2] += (targetZ - modeWeights[2]) * lerpRate

      smoothPointer[0] += (pointer.x - smoothPointer[0]) * lerpRate
      smoothPointer[1] += (pointer.y - smoothPointer[1]) * lerpRate
      const targetActive = pointer.active ? 1.0 : 0.18
      smoothActive += (targetActive - smoothActive) * lerpRate

      elapsed += Math.min(dt, 0.05)
      timeVal = 3.6 + elapsed
    }

    gl.useProgram(program)
    gl.uniform2f(uResolution, canvas.width, canvas.height)
    gl.uniform1f(uTime, timeVal)
    gl.uniform2f(uPointer, smoothPointer[0], smoothPointer[1])
    gl.uniform1f(uPointerActive, smoothActive)
    gl.uniform3f(uModeWeights, modeWeights[0], modeWeights[1], modeWeights[2])
    gl.drawArrays(gl.TRIANGLES, 0, 6)
  }

  const stopLoop = () => {
    if (rafId) {
      window.cancelAnimationFrame(rafId)
      rafId = 0
    }
  }

  const tick = (now: number) => {
    if (disposed || reducedMotion || !inView) {
      rafId = 0
      return
    }
    const dt = Math.max(0, (now - lastNow) / 1000)
    lastNow = now
    drawFrame(dt)
    rafId = window.requestAnimationFrame(tick)
  }

  const startLoop = () => {
    if (disposed || reducedMotion || !inView || rafId) return
    lastNow = performance.now()
    rafId = window.requestAnimationFrame(tick)
  }

  const handleContextLost = (e: Event) => {
    e.preventDefault()
    stopLoop()
    onContextLost()
  }
  canvas.addEventListener('webglcontextlost', handleContextLost, { once: true })

  let resizeObserver: ResizeObserver | null = null
  if (typeof ResizeObserver !== 'undefined') {
    resizeObserver = new ResizeObserver(() => {
      syncSize()
      drawFrame(0)
    })
    resizeObserver.observe(host)
  } else {
    window.addEventListener('resize', syncSize)
  }

  let intersectionObserver: IntersectionObserver | null = null
  if (typeof IntersectionObserver !== 'undefined') {
    intersectionObserver = new IntersectionObserver(
      (entries) => {
        const entry = entries[0]
        if (!entry) return
        inView = entry.isIntersecting
        if (inView) {
          drawFrame(0)
          startLoop()
        } else {
          stopLoop()
        }
      },
      { rootMargin: '120px 0px' },
    )
    intersectionObserver.observe(host)
  }

  syncSize()
  drawFrame(0)
  startLoop()

  return {
    setMode(nextMode) {
      mode = nextMode
      if (reducedMotion || !inView) {
        drawFrame(0)
      }
    },
    setReducedMotion(nextReduced) {
      reducedMotion = nextReduced
      if (reducedMotion) {
        stopLoop()
        drawFrame(0)
      } else {
        drawFrame(0)
        startLoop()
      }
    },
    dispose() {
      disposed = true
      stopLoop()
      resizeObserver?.disconnect()
      intersectionObserver?.disconnect()
      window.removeEventListener('resize', syncSize)
      canvas.removeEventListener('webglcontextlost', handleContextLost)
      gl?.deleteBuffer(buffer)
      gl?.deleteProgram(program)
    },
  }
}
