import { execFile } from 'node:child_process';
import { access, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { createAbortError, isAbortError } from '#/kosong/contract/errors';

import { mediaExtensionForMime } from './mediaRef';

export const AV_INLINE_BYTE_BUDGET = 12 * 1024 * 1024;
export const UNCOMPRESSED_AUDIO_INLINE_BYTE_BUDGET = 1 * 1024 * 1024;

const UNCOMPRESSED_AUDIO_MIMES: ReadonlySet<string> = new Set([
  'audio/wav',
  'audio/x-wav',
  'audio/wave',
  'audio/vnd.wave',
  'audio/pcm',
  'audio/l16',
  'audio/aiff',
  'audio/x-aiff',
]);

const DEFAULT_FFMPEG_TIMEOUT_MS = 120_000;
const DEFAULT_FFPROBE_TIMEOUT_MS = 10_000;
const FFMPEG_MAX_BUFFER_BYTES = 4 * 1024 * 1024;
const VIDEO_PASS1_MAX_FPS = 2;
const VIDEO_PASS2_MAX_FPS = 1;
const MIN_VIDEO_FPS = 0.1;
const MAX_PROBED_FPS = 240;
const VIDEO_PASS2_BUDGET_UTILIZATION = 0.88;
const AUDIO_PASS2_BUDGET_UTILIZATION = 0.9;
const MIN_VIDEO_PASS2_KBPS = 32;
const MAX_VIDEO_PASS2_KBPS = 1200;
const MIN_AUDIO_PASS2_KBPS = 8;
const MAX_AUDIO_PASS2_KBPS = 24;

export type AvCompressRunner = (
  command: string,
  args: readonly string[],
  options: { readonly signal?: AbortSignal; readonly timeoutMs: number },
) => Promise<{ readonly stdout: string; readonly stderr: string }>;

export interface CompressAvOptions {
  readonly byteBudget?: number;
  readonly signal?: AbortSignal;
  readonly ffmpegPath?: string;
  readonly ffprobePath?: string;
  readonly timeoutMs?: number;
  readonly runner?: AvCompressRunner;
  readonly allowWinGetFallback?: boolean;
  readonly force?: boolean;
}

export interface CompressAvResult {
  readonly data: Uint8Array;
  readonly mimeType: string;
  readonly changed: boolean;
  readonly originalByteLength: number;
  readonly finalByteLength: number;
  readonly durationSeconds?: number;
  readonly truncated?: boolean;
}

let configuredAvRunner: AvCompressRunner | undefined;
let configuredAvByteBudget: number | undefined;
let cachedWinGetFfmpegPath: string | null | undefined;
let winGetLookupInFlight: Promise<string | null> | undefined;

export function setConfiguredAvCompressRunner(runner: AvCompressRunner | undefined): void {
  configuredAvRunner = runner;
}

export function setConfiguredAvInlineByteBudget(budget: number | undefined): void {
  configuredAvByteBudget =
    budget !== undefined && Number.isInteger(budget) && budget > 0 ? budget : undefined;
}

export function isUncompressedAudioMime(mimeType: string): boolean {
  const normalized = mimeType.split(';', 1)[0]?.trim().toLowerCase() ?? '';
  return UNCOMPRESSED_AUDIO_MIMES.has(normalized);
}

export function resolveAvInlineByteBudget(): number {
  return configuredAvByteBudget ?? AV_INLINE_BYTE_BUDGET;
}

export function resolveAvInlineByteBudgetForMime(mimeType: string): number {
  if (configuredAvByteBudget !== undefined) return configuredAvByteBudget;
  return isUncompressedAudioMime(mimeType) ? UNCOMPRESSED_AUDIO_INLINE_BYTE_BUDGET : AV_INLINE_BYTE_BUDGET;
}

const defaultRunner: AvCompressRunner = (command, args, options) =>
  new Promise((resolve, reject) => {
    execFile(
      command,
      [...args],
      {
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: FFMPEG_MAX_BUFFER_BYTES,
        signal: options.signal,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error !== null) {
          reject(error);
          return;
        }
        resolve({ stdout: stdout ?? '', stderr: stderr ?? '' });
      },
    );
  });

function isEnoentError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && (error as { code?: unknown }).code === 'ENOENT';
}

async function fileExists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch {
    return false;
  }
}

/**
 * Searches the Windows WinGet installation directories for an `ffmpeg.exe` binary.
 */
export async function findWinGetFfmpegBinary(localAppData: string): Promise<string | null> {
  const trimmed = localAppData.trim();
  if (trimmed.length === 0) return null;
  const winGetRoot = join(trimmed, 'Microsoft', 'WinGet');
  const linkCandidate = join(winGetRoot, 'Links', 'ffmpeg.exe');
  if (await fileExists(linkCandidate)) return linkCandidate;

  const packagesDir = join(winGetRoot, 'Packages');
  let packageEntries: string[];
  try {
    packageEntries = await readdir(packagesDir);
  } catch {
    return null;
  }
  const matchingPackages = packageEntries
    .filter((entry) => /ffmpeg/iu.test(entry))
    .toSorted()
    .toReversed();

  for (const pkg of matchingPackages) {
    const pkgDir = join(packagesDir, pkg);
    const directBin = join(pkgDir, 'bin', 'ffmpeg.exe');
    if (await fileExists(directBin)) return directBin;
    let subEntries: string[];
    try {
      subEntries = await readdir(pkgDir);
    } catch {
      continue;
    }
    for (const sub of subEntries.toSorted().toReversed()) {
      const candidate = join(pkgDir, sub, 'bin', 'ffmpeg.exe');
      if (await fileExists(candidate)) return candidate;
    }
  }
  return null;
}

async function resolveCachedWinGetFfmpegPath(forceRefresh = false): Promise<string | null> {
  if (!forceRefresh && typeof cachedWinGetFfmpegPath === 'string') return cachedWinGetFfmpegPath;
  if (forceRefresh || cachedWinGetFfmpegPath === null) {
    cachedWinGetFfmpegPath = undefined;
  }
  if (winGetLookupInFlight === undefined) {
    const localAppData = process.env['LOCALAPPDATA'] ?? '';
    winGetLookupInFlight = findWinGetFfmpegBinary(localAppData)
      .then((found) => {
        cachedWinGetFfmpegPath = found;
        return found;
      })
      .finally(() => {
        winGetLookupInFlight = undefined;
      });
  }
  return winGetLookupInFlight;
}

function hasExplicitFfmpegPath(explicit: string | undefined): boolean {
  const trimmed = explicit?.trim();
  if (trimmed !== undefined && trimmed.length > 0) return true;
  const envPath = process.env['KIKI_FFMPEG_PATH']?.trim();
  return envPath !== undefined && envPath.length > 0;
}

function resolveFfmpegPath(explicit: string | undefined, allowWinGetFallback: boolean): string {
  const trimmed = explicit?.trim();
  if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  const envPath = process.env['KIKI_FFMPEG_PATH']?.trim();
  if (envPath !== undefined && envPath.length > 0) return envPath;
  if (allowWinGetFallback && typeof cachedWinGetFfmpegPath === 'string') {
    return cachedWinGetFfmpegPath;
  }
  return 'ffmpeg';
}

function resolveFfprobePath(explicit: string | undefined, ffmpegPath: string): string {
  const trimmed = explicit?.trim();
  if (trimmed !== undefined && trimmed.length > 0) return trimmed;
  const envPath = process.env['KIKI_FFPROBE_PATH']?.trim();
  if (envPath !== undefined && envPath.length > 0) return envPath;
  if (/ffmpeg(\.exe)?$/iu.test(ffmpegPath)) {
    return ffmpegPath.replace(/ffmpeg(\.exe)?$/iu, 'ffprobe$1');
  }
  return 'ffprobe';
}

async function runFfmpegCommand(
  state: { ffmpegPath: string },
  args: readonly string[],
  runner: AvCompressRunner,
  options: {
    readonly signal?: AbortSignal;
    readonly timeoutMs: number;
    readonly allowWinGetFallback: boolean;
  },
): Promise<{ readonly stdout: string; readonly stderr: string }> {
  try {
    return await runner(state.ffmpegPath, args, {
      signal: options.signal,
      timeoutMs: options.timeoutMs,
    });
  } catch (error) {
    const usedStaleWinGetCache =
      typeof cachedWinGetFfmpegPath === 'string' && state.ffmpegPath === cachedWinGetFfmpegPath;
    if (
      options.allowWinGetFallback &&
      (state.ffmpegPath === 'ffmpeg' || usedStaleWinGetCache) &&
      isEnoentError(error)
    ) {
      const discovered = await resolveCachedWinGetFfmpegPath(usedStaleWinGetCache);
      if (discovered !== null && discovered !== state.ffmpegPath) {
        state.ffmpegPath = discovered;
        return runner(discovered, args, {
          signal: options.signal,
          timeoutMs: options.timeoutMs,
        });
      }
    }
    throw error;
  }
}

function passthroughResult(bytes: Uint8Array, mimeType: string, durationSeconds?: number): CompressAvResult {
  return {
    data: bytes,
    mimeType,
    changed: false,
    originalByteLength: bytes.length,
    finalByteLength: bytes.length,
    durationSeconds,
  };
}

function parseFrameRate(raw: string): number | undefined {
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed === '0/0' || trimmed === 'N/A') continue;
    const parts = trimmed.split('/', 2);
    const num = Number(parts[0]);
    const den = parts.length === 2 ? Number(parts[1]) : 1;
    if (!Number.isFinite(num) || !Number.isFinite(den) || num <= 0 || den <= 0) continue;
    const fps = num / den;
    if (Number.isFinite(fps) && fps > 0 && fps <= MAX_PROBED_FPS) return fps;
  }
  return undefined;
}

function formatFps(fps: number): string {
  return String(Number(fps.toFixed(3)));
}

function parseDurationSeconds(raw: string): number | undefined {
  for (const line of raw.split(/\r?\n/u)) {
    const trimmed = line.trim();
    if (trimmed.length === 0 || trimmed === 'N/A') continue;
    const value = Number(trimmed);
    if (Number.isFinite(value) && value > 0) return value;
  }
  return undefined;
}

async function runFfprobe(
  args: readonly string[],
  state: { ffmpegPath: string },
  explicitFfprobePath: string | undefined,
  runner: AvCompressRunner,
  signal: AbortSignal | undefined,
  allowWinGetFallback: boolean,
): Promise<string | undefined> {
  const initialProbe = resolveFfprobePath(explicitFfprobePath, state.ffmpegPath);
  try {
    const { stdout } = await runner(initialProbe, args, {
      signal,
      timeoutMs: DEFAULT_FFPROBE_TIMEOUT_MS,
    });
    return stdout;
  } catch (error) {
    if (signal?.aborted === true || isAbortError(error)) throw createAbortError();
    const usedStaleWinGetCache =
      typeof cachedWinGetFfmpegPath === 'string' && state.ffmpegPath === cachedWinGetFfmpegPath;
    if (
      allowWinGetFallback &&
      (initialProbe === 'ffprobe' || usedStaleWinGetCache) &&
      isEnoentError(error)
    ) {
      const discovered = await resolveCachedWinGetFfmpegPath(usedStaleWinGetCache);
      if (discovered !== null && discovered !== state.ffmpegPath) {
        state.ffmpegPath = discovered;
        const fallbackProbe = resolveFfprobePath(explicitFfprobePath, discovered);
        try {
          const { stdout } = await runner(fallbackProbe, args, {
            signal,
            timeoutMs: DEFAULT_FFPROBE_TIMEOUT_MS,
          });
          return stdout;
        } catch (retryError) {
          if (Boolean(signal?.aborted) || isAbortError(retryError)) throw createAbortError();
          return undefined;
        }
      }
    }
    return undefined;
  }
}

async function probeMediaDurationSeconds(
  inputPath: string,
  state: { ffmpegPath: string },
  explicitFfprobePath: string | undefined,
  runner: AvCompressRunner,
  signal: AbortSignal | undefined,
  allowWinGetFallback: boolean,
): Promise<number | undefined> {
  const stdout = await runFfprobe(
    [
      '-v',
      'error',
      '-show_entries',
      'format=duration',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ],
    state,
    explicitFfprobePath,
    runner,
    signal,
    allowWinGetFallback,
  );
  return stdout === undefined ? undefined : parseDurationSeconds(stdout);
}

async function probeVideoFps(
  inputPath: string,
  state: { ffmpegPath: string },
  explicitFfprobePath: string | undefined,
  runner: AvCompressRunner,
  signal: AbortSignal | undefined,
  allowWinGetFallback: boolean,
): Promise<number | undefined> {
  const stdout = await runFfprobe(
    [
      '-v',
      'error',
      '-select_streams',
      'v:0',
      '-show_entries',
      'stream=avg_frame_rate,r_frame_rate',
      '-of',
      'default=noprint_wrappers=1:nokey=1',
      inputPath,
    ],
    state,
    explicitFfprobePath,
    runner,
    signal,
    allowWinGetFallback,
  );
  return stdout === undefined ? undefined : parseFrameRate(stdout);
}

async function readNonEmptyFile(path: string): Promise<Uint8Array | undefined> {
  try {
    const buf = await readFile(path);
    return buf.length > 0 ? new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Compresses inline video bytes with local ffmpeg when they exceed the inline byte budget.
 * Files at or below budget pass through untouched without spawning ffmpeg.
 */
export async function compressVideoForModel(
  bytes: Uint8Array,
  mimeType: string,
  options: CompressAvOptions = {},
): Promise<CompressAvResult> {
  options.signal?.throwIfAborted();
  const byteBudget = options.byteBudget ?? resolveAvInlineByteBudget();
  if (bytes.length === 0 || bytes.length <= byteBudget) {
    return passthroughResult(bytes, mimeType);
  }

  const runner = options.runner ?? configuredAvRunner ?? defaultRunner;
  const useDefaultRunner = runner === defaultRunner;
  const allowWinGetFallback =
    options.allowWinGetFallback ??
    (useDefaultRunner && process.platform === 'win32' && !hasExplicitFfmpegPath(options.ffmpegPath));
  const binState = { ffmpegPath: resolveFfmpegPath(options.ffmpegPath, allowWinGetFallback) };
  const timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
  const inputExt = mediaExtensionForMime(mimeType) ?? '.bin';
  const workDir = await mkdtemp(join(tmpdir(), 'kiki-av-'));
  const inputPath = join(workDir, `input${inputExt}`);
  const pass1Path = join(workDir, 'out-pass1.mp4');
  const pass2Path = join(workDir, 'out-pass2.mp4');

  let durationSec: number | undefined;
  try {
    await writeFile(inputPath, bytes);
    options.signal?.throwIfAborted();

    const [sourceFps, probedDuration] = await Promise.all([
      probeVideoFps(
        inputPath,
        binState,
        options.ffprobePath,
        runner,
        options.signal,
        allowWinGetFallback,
      ),
      probeMediaDurationSeconds(
        inputPath,
        binState,
        options.ffprobePath,
        runner,
        options.signal,
        allowWinGetFallback,
      ).catch(() => undefined),
    ]);
    durationSec = probedDuration;
    const pass1Fps =
      sourceFps === undefined ? VIDEO_PASS1_MAX_FPS : Math.max(MIN_VIDEO_FPS, Math.min(sourceFps, VIDEO_PASS1_MAX_FPS));
    const pass2Fps =
      sourceFps === undefined ? VIDEO_PASS2_MAX_FPS : Math.max(MIN_VIDEO_FPS, Math.min(sourceFps, VIDEO_PASS2_MAX_FPS));

    let best: Uint8Array | undefined;
    await runFfmpegCommand(
      binState,
      [
        '-nostdin',
        '-y',
        '-i',
        inputPath,
        '-vf',
        `fps=fps=${formatFps(pass1Fps)}:round=near,scale='trunc(min(1280,iw)/2)*2':-2:flags=lanczos`,
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '28',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'aac',
        '-b:a',
        '32k',
        pass1Path,
      ],
      runner,
      { signal: options.signal, timeoutMs, allowWinGetFallback },
    );
    options.signal?.throwIfAborted();

    const pass1Bytes = await readNonEmptyFile(pass1Path);
    if (pass1Bytes !== undefined) {
      best = pass1Bytes;
      if (pass1Bytes.length <= byteBudget) {
        if (pass1Bytes.length < bytes.length) {
          return {
            data: pass1Bytes,
            mimeType: 'video/mp4',
            changed: true,
            originalByteLength: bytes.length,
            finalByteLength: pass1Bytes.length,
            durationSeconds: durationSec,
          };
        }
        return passthroughResult(bytes, mimeType, durationSec);
      }
    }

    const pass2VideoArgs: string[] = [
      '-nostdin',
      '-y',
      '-i',
      inputPath,
      '-vf',
      `fps=fps=${formatFps(pass2Fps)}:round=near,scale='trunc(min(960,iw)/2)*2':-2:flags=lanczos`,
      '-c:v',
      'libx264',
      '-preset',
      'veryfast',
    ];
    if (durationSec !== undefined) {
      const totalKbps = Math.floor((byteBudget * VIDEO_PASS2_BUDGET_UTILIZATION * 8) / (durationSec * 1000));
      const audioKbps = totalKbps < 80 ? 16 : 24;
      const videoKbps = Math.max(
        MIN_VIDEO_PASS2_KBPS,
        Math.min(MAX_VIDEO_PASS2_KBPS, totalKbps - audioKbps),
      );
      pass2VideoArgs.push(
        '-b:v',
        `${String(videoKbps)}k`,
        '-maxrate',
        `${String(Math.max(videoKbps + 8, Math.round(videoKbps * 1.2)))}k`,
        '-bufsize',
        `${String(videoKbps * 2)}k`,
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'aac',
        '-b:a',
        `${String(audioKbps)}k`,
        pass2Path,
      );
    } else {
      pass2VideoArgs.push(
        '-crf',
        '32',
        '-pix_fmt',
        'yuv420p',
        '-movflags',
        '+faststart',
        '-ac',
        '1',
        '-ar',
        '16000',
        '-c:a',
        'aac',
        '-b:a',
        '24k',
        pass2Path,
      );
    }
    try {
      await runFfmpegCommand(
        binState,
        pass2VideoArgs,
        runner,
        { signal: options.signal, timeoutMs, allowWinGetFallback },
      );
      options.signal?.throwIfAborted();
      const pass2Bytes = await readNonEmptyFile(pass2Path);
      if (pass2Bytes !== undefined && (best === undefined || pass2Bytes.length < best.length)) {
        best = pass2Bytes;
      }
    } catch (error) {
      if (options.signal?.aborted === true || isAbortError(error)) throw createAbortError();
    }

    if (best !== undefined && best.length < bytes.length) {
      return {
        data: best,
        mimeType: 'video/mp4',
        changed: true,
        originalByteLength: bytes.length,
        finalByteLength: best.length,
        durationSeconds: durationSec,
      };
    }
    return passthroughResult(bytes, mimeType, durationSec);
  } catch (error) {
    if (options.signal?.aborted === true || isAbortError(error)) throw createAbortError();
    return passthroughResult(bytes, mimeType, durationSec);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Compresses inline audio bytes with local ffmpeg when they exceed the inline byte budget.
 * Files at or below budget pass through untouched without spawning ffmpeg.
 */
export async function compressAudioForModel(
  bytes: Uint8Array,
  mimeType: string,
  options: CompressAvOptions = {},
): Promise<CompressAvResult> {
  options.signal?.throwIfAborted();
  const byteBudget = options.byteBudget ?? resolveAvInlineByteBudgetForMime(mimeType);
  if (bytes.length === 0 || (bytes.length <= byteBudget && options.force !== true)) {
    return passthroughResult(bytes, mimeType);
  }

  const runner = options.runner ?? configuredAvRunner ?? defaultRunner;
  const useDefaultRunner = runner === defaultRunner;
  const allowWinGetFallback =
    options.allowWinGetFallback ??
    (useDefaultRunner && process.platform === 'win32' && !hasExplicitFfmpegPath(options.ffmpegPath));
  const binState = { ffmpegPath: resolveFfmpegPath(options.ffmpegPath, allowWinGetFallback) };
  const timeoutMs = options.timeoutMs ?? DEFAULT_FFMPEG_TIMEOUT_MS;
  const inputExt = mediaExtensionForMime(mimeType) ?? '.bin';
  const workDir = await mkdtemp(join(tmpdir(), 'kiki-av-'));
  const inputPath = join(workDir, `input${inputExt}`);
  const mp3Pass1Path = join(workDir, 'out-pass1.mp3');
  const mp3Pass2Path = join(workDir, 'out-pass2.mp3');
  const aacPass1Path = join(workDir, 'out-pass1.m4a');

  let durationSec: number | undefined;
  try {
    await writeFile(inputPath, bytes);
    options.signal?.throwIfAborted();

    durationSec = await probeMediaDurationSeconds(
      inputPath,
      binState,
      options.ffprobePath,
      runner,
      options.signal,
      allowWinGetFallback,
    ).catch(() => undefined);
    let best: { readonly data: Uint8Array; readonly mimeType: string; readonly truncated: boolean } | undefined;
    let codec: 'libmp3lame' | 'aac' = 'libmp3lame';

    try {
      await runFfmpegCommand(
        binState,
        [
          '-nostdin',
          '-y',
          '-i',
          inputPath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'libmp3lame',
          '-b:a',
          '32k',
          mp3Pass1Path,
        ],
        runner,
        { signal: options.signal, timeoutMs, allowWinGetFallback },
      );
      options.signal?.throwIfAborted();
      const pass1Bytes = await readNonEmptyFile(mp3Pass1Path);
      if (pass1Bytes !== undefined) {
        best = { data: pass1Bytes, mimeType: 'audio/mpeg', truncated: false };
      }
    } catch (error) {
      if (options.signal?.aborted === true || isAbortError(error)) throw createAbortError();
      codec = 'aac';
      await runFfmpegCommand(
        binState,
        [
          '-nostdin',
          '-y',
          '-i',
          inputPath,
          '-vn',
          '-ac',
          '1',
          '-ar',
          '16000',
          '-c:a',
          'aac',
          '-b:a',
          '32k',
          aacPass1Path,
        ],
        runner,
        { signal: options.signal, timeoutMs, allowWinGetFallback },
      );
      options.signal?.throwIfAborted();
      const aacBytes = await readNonEmptyFile(aacPass1Path);
      if (aacBytes !== undefined) {
        best = { data: aacBytes, mimeType: 'audio/mp4', truncated: false };
      }
    }

    if (best !== undefined && best.data.length <= byteBudget) {
      if (best.data.length < bytes.length || options.force === true) {
        return {
          data: best.data,
          mimeType: best.mimeType,
          changed: true,
          originalByteLength: bytes.length,
          finalByteLength: best.data.length,
          durationSeconds: durationSec,
        };
      }
      return passthroughResult(bytes, mimeType, durationSec);
    }

    const pass2OutPath = codec === 'libmp3lame' ? mp3Pass2Path : join(workDir, 'out-pass2.m4a');
    const pass2Mime = codec === 'libmp3lame' ? 'audio/mpeg' : 'audio/mp4';
    const pass2AudioArgs: string[] = [
      '-nostdin',
      '-y',
      '-i',
      inputPath,
      '-vn',
      '-ac',
      '1',
      '-ar',
      '16000',
      '-c:a',
      codec,
    ];
    if (durationSec !== undefined) {
      const targetKbps = Math.max(
        MIN_AUDIO_PASS2_KBPS,
        Math.min(
          MAX_AUDIO_PASS2_KBPS,
          Math.floor((byteBudget * AUDIO_PASS2_BUDGET_UTILIZATION * 8) / (durationSec * 1000)),
        ),
      );
      pass2AudioArgs.push('-b:a', `${String(targetKbps)}k`, pass2OutPath);
    } else {
      pass2AudioArgs.push('-b:a', '16k', pass2OutPath);
    }
    try {
      await runFfmpegCommand(
        binState,
        pass2AudioArgs,
        runner,
        { signal: options.signal, timeoutMs, allowWinGetFallback },
      );
      options.signal?.throwIfAborted();
      const pass2Bytes = await readNonEmptyFile(pass2OutPath);
      if (pass2Bytes !== undefined && (best === undefined || pass2Bytes.length < best.data.length)) {
        best = {
          data: pass2Bytes,
          mimeType: pass2Mime,
          truncated: false,
        };
      }
    } catch (error) {
      if (options.signal?.aborted === true || isAbortError(error)) throw createAbortError();
    }

    if (best !== undefined && (best.data.length < bytes.length || options.force === true)) {
      return {
        data: best.data,
        mimeType: best.mimeType,
        changed: true,
        originalByteLength: bytes.length,
        finalByteLength: best.data.length,
        durationSeconds: durationSec,
        ...(best.truncated ? { truncated: true } : {}),
      };
    }
    return passthroughResult(bytes, mimeType, durationSec);
  } catch (error) {
    if (options.signal?.aborted === true || isAbortError(error)) throw createAbortError();
    return passthroughResult(bytes, mimeType, durationSec);
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}

/**
 * Probes the duration of audio bytes with ffprobe, writing them to a temporary file.
 * Returns undefined when ffprobe is unavailable or the bytes carry no readable duration.
 */
export async function probeAudioDurationSeconds(
  bytes: Uint8Array,
  mimeType: string,
  options: CompressAvOptions = {},
): Promise<number | undefined> {
  options.signal?.throwIfAborted();
  if (bytes.length === 0) return undefined;
  const runner = options.runner ?? configuredAvRunner ?? defaultRunner;
  const useDefaultRunner = runner === defaultRunner;
  const allowWinGetFallback =
    options.allowWinGetFallback ??
    (useDefaultRunner && process.platform === 'win32' && !hasExplicitFfmpegPath(options.ffmpegPath));
  const binState = { ffmpegPath: resolveFfmpegPath(options.ffmpegPath, allowWinGetFallback) };
  const inputExt = mediaExtensionForMime(mimeType) ?? '.bin';
  const workDir = await mkdtemp(join(tmpdir(), 'kiki-av-probe-'));
  const inputPath = join(workDir, `input${inputExt}`);
  try {
    await writeFile(inputPath, bytes);
    return await probeMediaDurationSeconds(
      inputPath,
      binState,
      options.ffprobePath,
      runner,
      options.signal,
      allowWinGetFallback,
    );
  } catch (error) {
    if (options.signal?.aborted === true || isAbortError(error)) throw createAbortError();
    return undefined;
  } finally {
    await rm(workDir, { recursive: true, force: true }).catch(() => undefined);
  }
}
