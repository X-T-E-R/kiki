/**
 * Read media from the system clipboard with graceful platform fallbacks.
 *
 * kimi-core's LLM pipeline only accepts PNG/JPEG/GIF/WebP, and the
 * clipboard sources we query already emit those formats on supported
 * platforms — so we deliberately do not include a BMP→PNG converter.
 *
 * Lookup order:
 *   macOS file clipboard       -> osascript/AppKit file URLs
 *   macOS / Windows            -> native `@mariozechner/clipboard`
 *   Linux Wayland              -> wl-paste
 *   Linux X11                  -> xclip
 *   WSL (image not on Linux cb) -> PowerShell fallback via wslpath
 *
 * Returns `null` when no supported media is available, the format isn't
 * supported. On macOS a failed read reports the underlying error if no fallback succeeds.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { randomUUID } from 'node:crypto';
import { open, readFile, stat, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseImageMeta } from '#/utils/image/image-mime';

import {
  DEFAULT_LIST_TIMEOUT_MS,
  SUPPORTED_IMAGE_MIME_TYPES,
  baseMimeType,
  isFileLikeNativeFormat,
  isSupportedImageMimeType,
  isWaylandSession,
  isWSL,
  parseTargetList,
  runCommandAsync,
  safeAvailableFormats,
  type RunCommand,
  type RunCommandAsync,
  type RunCommandOptions,
} from './clipboard-common';
import { clipboard, type ClipboardModule } from './clipboard-native';

export interface ClipboardImage {
  kind: 'image';
  bytes: Uint8Array;
  mimeType: string;
}

export interface ClipboardVideo {
  kind: 'video';
  mimeType: string;
  filename: string;
  sourcePath: string;
}

export type ClipboardMedia = ClipboardImage | ClipboardVideo;

export class ClipboardMediaError extends Error {
  constructor(message: string, options?: ErrorOptions) {
    super(message, options);
    this.name = 'ClipboardMediaError';
  }
}

const MAX_VIDEO_BYTES = 100 * 1024 * 1024;
const MAX_IMAGE_BYTES = 100 * 1024 * 1024;
const IMAGE_HEADER_PROBE_BYTES = 64;

const VIDEO_MIME_BY_SUFFIX: Readonly<Record<string, string>> = Object.freeze({
  '.mp4': 'video/mp4',
  '.mpg': 'video/mpeg',
  '.mpeg': 'video/mpeg',
  '.mkv': 'video/x-matroska',
  '.avi': 'video/x-msvideo',
  '.mov': 'video/quicktime',
  '.ogv': 'video/ogg',
  '.wmv': 'video/x-ms-wmv',
  '.webm': 'video/webm',
  '.m4v': 'video/x-m4v',
  '.flv': 'video/x-flv',
  '.3gp': 'video/3gpp',
  '.3g2': 'video/3gpp2',
});

const DEFAULT_READ_TIMEOUT_MS = 3000;
const DEFAULT_POWERSHELL_TIMEOUT_MS = 5000;

const MACOS_FILE_PATH_SCRIPT = String.raw`
ObjC.import('AppKit');
ObjC.import('Foundation');

const out = [];
const pb = $.NSPasteboard.generalPasteboard;
if (String(pb) !== '[id nil]') {
  let urlError;
  try {
    const options = $.NSMutableDictionary.dictionary;
    options.setObjectForKey($.NSNumber.numberWithBool(true), $.NSPasteboardURLReadingFileURLsOnlyKey);
    const urls = pb.readObjectsForClassesOptions([$.NSURL], options);
    const count = urls ? urls.count : 0;
    for (let i = 0; i < count; i++) {
      const value = urls.objectAtIndex(i).path;
      const path = value ? ObjC.unwrap(value) : '';
      if (path) out.push(path);
    }
  } catch (error) { urlError = error; }

  if (out.length === 0) {
    try {
      const files = ObjC.deepUnwrap(pb.propertyListForType('NSFilenamesPboardType'));
      if (Array.isArray(files)) {
        for (const path of files) {
          if (path) out.push(String(path));
        }
      } else if (files) {
        out.push(String(files));
      }
    } catch (error) {
      if (urlError) throw urlError;
    }
  }
}
out.join('\n');
`.trim();

function selectPreferredImageMimeType(candidates: string[]): string | null {
  const normalized = candidates
    .map((t) => t.trim())
    .filter((t) => t.length > 0)
    .map((raw) => ({ raw, base: baseMimeType(raw) }));

  for (const preferred of SUPPORTED_IMAGE_MIME_TYPES) {
    const match = normalized.find((t) => t.base === preferred);
    if (match !== undefined) return match.raw;
  }
  const anyImage = normalized.find((t) => t.base.startsWith('image/'));
  return anyImage?.raw ?? null;
}

function videoMimeFromPath(path: string): string | null {
  const dot = path.lastIndexOf('.');
  if (dot < 0) return null;
  const suffix = path.slice(dot).toLowerCase();
  return VIDEO_MIME_BY_SUFFIX[suffix] ?? null;
}

function parseClipboardPaths(text: string): string[] {
  return splitClipboardPathLines(text)
    .map((line) => line.trim())
    .filter((line) => line.length > 0 && !line.startsWith('#'))
    .map((line) => {
      if (line.startsWith('file://')) {
        try {
          return fileURLToPath(line);
        } catch {
          return '';
        }
      }
      return line;
    })
    .filter((line) => line.length > 0 && isAbsolute(line));
}

function splitClipboardPathLines(text: string): string[] {
  const lines: string[] = [];
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const char = text[i];
    if (char === '\r' || char === '\n' || text.codePointAt(i) === 0) {
      lines.push(text.slice(start, i));
      start = i + 1;
    }
  }
  lines.push(text.slice(start));
  return lines;
}

function hasSupportedImageSignature(header: Uint8Array): boolean {
  if (header.length >= 8 &&
    header[0] === 0x89 && header[1] === 0x50 && header[2] === 0x4e && header[3] === 0x47 &&
    header[4] === 0x0d && header[5] === 0x0a && header[6] === 0x1a && header[7] === 0x0a) {
    return true;
  }
  if (header.length >= 3 && header[0] === 0xff && header[1] === 0xd8 && header[2] === 0xff) {
    return true;
  }
  if (header.length >= 6 &&
    header[0] === 0x47 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x38 &&
    (header[4] === 0x37 || header[4] === 0x39) && header[5] === 0x61) {
    return true;
  }
  if (header.length >= 12 &&
    header[0] === 0x52 && header[1] === 0x49 && header[2] === 0x46 && header[3] === 0x46 &&
    header[8] === 0x57 && header[9] === 0x45 && header[10] === 0x42 && header[11] === 0x50) {
    return true;
  }
  return false;
}

async function readImagePath(path: string): Promise<ClipboardImage | null> {
  const fileStat = await stat(path);
  if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_IMAGE_BYTES) return null;

  const probeLen = Math.min(IMAGE_HEADER_PROBE_BYTES, fileStat.size);
  const header = Buffer.alloc(probeLen);
  const handle = await open(path, 'r');
  let bytesRead: number;
  try {
    ({ bytesRead } = await handle.read(header, 0, probeLen, 0));
  } finally {
    await handle.close();
  }
  if (bytesRead === 0 || !hasSupportedImageSignature(header.subarray(0, bytesRead))) {
    return null;
  }

  const bytes = await readFile(path);
  if (bytes.length === 0 || bytes.length > MAX_IMAGE_BYTES) return null;

  const meta = parseImageMeta(bytes);
  if (meta === null) return null;
  return { kind: 'image', bytes: new Uint8Array(bytes), mimeType: meta.mime };
}

async function readVideoPath(path: string): Promise<ClipboardVideo | null> {
  const mimeType = videoMimeFromPath(path);
  if (mimeType === null) return null;
  const fileStat = await stat(path);
  if (!fileStat.isFile()) return null;
  if (fileStat.size > MAX_VIDEO_BYTES) {
    throw new ClipboardMediaError(
      `Video is ${(fileStat.size / 1024 / 1024).toFixed(1)} MB; maximum supported size is 100 MB.`,
    );
  }
  return {
    kind: 'video',
    mimeType,
    filename: basename(path),
    sourcePath: path,
  };
}

async function readMediaPath(path: string): Promise<ClipboardMedia | null> {
  // Video files are never opened as images.
  const video = await readVideoPath(path);
  if (video !== null) return video;
  return readImagePath(path);
}

async function readMediaFromPaths(paths: readonly string[], probeFailure?: ClipboardMediaError): Promise<ClipboardMedia | null> {
  let unreadable = false;
  for (const path of paths) {
    try {
      const media = await readMediaPath(path);
      if (media !== null) return media;
    } catch (error) {
      if (!(error instanceof Error && 'syscall' in error)) throw error;
      unreadable = true;
    }
  }
  if (unreadable && probeFailure !== undefined) throw probeFailure;
  return null;
}

async function readMediaFromText(text: string): Promise<ClipboardMedia | null> {
  return readMediaFromPaths(parseClipboardPaths(text));
}

async function invokeCommand(
  run: RunCommand | RunCommandAsync,
  command: string,
  args: string[],
  options?: RunCommandOptions,
): Promise<{ stdout: Buffer; ok: boolean }> {
  return run(command, args, {
    timeoutMs: options?.timeoutMs ?? DEFAULT_READ_TIMEOUT_MS,
    env: options?.env,
  });
}

async function readClipboardFileMediaViaWlPaste(run: RunCommand | RunCommandAsync): Promise<ClipboardMedia | null> {
  const list = await invokeCommand(run, 'wl-paste', ['--list-types'], {
    timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
  });
  if (!list.ok) return null;

  const types = parseTargetList(list.stdout);
  const uriType = types.find((t) => baseMimeType(t) === 'text/uri-list');
  if (uriType === undefined) return null;

  const uris = await invokeCommand(run, 'wl-paste', ['--type', uriType, '--no-newline']);
  return uris.ok ? readMediaFromText(uris.stdout.toString('utf-8')) : null;
}

async function readClipboardImageViaWlPaste(run: RunCommand | RunCommandAsync): Promise<ClipboardImage | null> {
  const list = await invokeCommand(run, 'wl-paste', ['--list-types'], {
    timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
  });
  if (!list.ok) return null;

  const selected = selectPreferredImageMimeType(parseTargetList(list.stdout));
  if (selected === null) return null;

  const data = await invokeCommand(run, 'wl-paste', ['--type', selected, '--no-newline']);
  if (!data.ok || data.stdout.length === 0) return null;
  return { kind: 'image', bytes: data.stdout, mimeType: baseMimeType(selected) };
}

async function readClipboardFileMediaViaXclip(run: RunCommand | RunCommandAsync): Promise<ClipboardMedia | null> {
  const targets = await invokeCommand(run, 'xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], {
    timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
  });
  if (!targets.ok) return null;

  const candidates = parseTargetList(targets.stdout);
  const uriType = candidates.find((t) => baseMimeType(t) === 'text/uri-list');
  if (uriType === undefined) return null;

  const uris = await invokeCommand(run, 'xclip', ['-selection', 'clipboard', '-t', uriType, '-o']);
  return uris.ok ? readMediaFromText(uris.stdout.toString('utf-8')) : null;
}

async function readClipboardImageViaXclip(run: RunCommand | RunCommandAsync): Promise<ClipboardImage | null> {
  const targets = await invokeCommand(run, 'xclip', ['-selection', 'clipboard', '-t', 'TARGETS', '-o'], {
    timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
  });

  const candidates = targets.ok ? parseTargetList(targets.stdout) : [];
  const preferred = candidates.length > 0 ? selectPreferredImageMimeType(candidates) : null;
  const tryTypes =
    preferred !== null
      ? [preferred, ...SUPPORTED_IMAGE_MIME_TYPES]
      : [...SUPPORTED_IMAGE_MIME_TYPES];

  for (const mime of tryTypes) {
    const data = await invokeCommand(run, 'xclip', ['-selection', 'clipboard', '-t', mime, '-o']);
    if (data.ok && data.stdout.length > 0) {
      return { kind: 'image', bytes: data.stdout, mimeType: baseMimeType(mime) };
    }
  }
  return null;
}

/**
 * Windows clipboard images (Win+Shift+S) don't bridge into the WSL
 * Linux clipboard. PowerShell reaches the Windows clipboard directly;
 * we round-trip via a temp PNG because binary stdout is unreliable
 * across the WSL interop boundary.
 */
async function readClipboardImageViaPowerShell(run: RunCommand | RunCommandAsync): Promise<ClipboardImage | null> {
  const tmpFile = join(tmpdir(), `kimi-wsl-clip-${randomUUID()}.png`);
  try {
    const winPathResult = await invokeCommand(run, 'wslpath', ['-w', tmpFile], {
      timeoutMs: DEFAULT_LIST_TIMEOUT_MS,
    });
    if (!winPathResult.ok) return null;
    const winPath = winPathResult.stdout.toString('utf-8').trim();
    if (winPath.length === 0) return null;

    const psScript = [
      'Add-Type -AssemblyName System.Windows.Forms',
      'Add-Type -AssemblyName System.Drawing',
      '$path = $env:KIKI_WSL_CLIPBOARD_IMAGE_PATH',
      '$img = [System.Windows.Forms.Clipboard]::GetImage()',
      "if ($img) { $img.Save($path, [System.Drawing.Imaging.ImageFormat]::Png); Write-Output 'ok' } else { Write-Output 'empty' }",
    ].join('; ');

    const result = await invokeCommand(run, 'powershell.exe', ['-NoProfile', '-Command', psScript], {
      timeoutMs: DEFAULT_POWERSHELL_TIMEOUT_MS,
      env: { ...process.env, KIKI_WSL_CLIPBOARD_IMAGE_PATH: winPath },
    });
    if (!result.ok) return null;
    if (result.stdout.toString('utf-8').trim() !== 'ok') return null;

    const bytes = await readFile(tmpFile);
    if (bytes.length === 0) return null;
    return { kind: 'image', bytes: new Uint8Array(bytes), mimeType: 'image/png' };
  } catch {
    return null;
  } finally {
    await unlink(tmpFile).catch(() => {
      // ignore cleanup errors
    });
  }
}

async function readClipboardFilePathsViaMacOs(run?: RunCommand | RunCommandAsync): Promise<string[]> {
  const args = ['-l', 'JavaScript', '-e', MACOS_FILE_PATH_SCRIPT];
  if (run === undefined) {
    const { stdout } = await promisify(execFile)('osascript', args, { timeout: DEFAULT_LIST_TIMEOUT_MS });
    return parseClipboardPaths(stdout);
  }
  const result = await run('osascript', args, { timeoutMs: DEFAULT_LIST_TIMEOUT_MS });
  if (!result.ok) throw new Error('osascript failed');
  return parseClipboardPaths(result.stdout.toString('utf-8'));
}

async function readClipboardFileMediaViaNativeText(
  clip: ClipboardModule | null,
): Promise<{ media: ClipboardMedia | null; lookedFileLike: boolean }> {
  if (clip === null) return { media: null, lookedFileLike: false };

  const formats = safeAvailableFormats(clip);
  const lookedFileLike = formats.some(isFileLikeNativeFormat);
  if (!lookedFileLike || clip.getText === undefined) {
    return { media: null, lookedFileLike };
  }

  try {
    return { media: await readMediaFromText(await clip.getText()), lookedFileLike };
  } catch (error) {
    if (error instanceof ClipboardMediaError) throw error;
    return { media: null, lookedFileLike };
  }
}

async function readClipboardImageViaNative(
  clip: ClipboardModule | null = clipboard,
): Promise<ClipboardImage | null> {
  if (clip === null) return null;

  if (!clip.hasImage()) return null;
  const data = await clip.getImageBinary();
  if (data.length === 0) return null;
  return { kind: 'image', bytes: Uint8Array.from(data), mimeType: 'image/png' };
}

export async function readClipboardMedia(options?: {
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  clipboard?: ClipboardModule | null;
  /** Runs the macOS file-URL probe; async by default so it never blocks input. */
  runCommand?: RunCommand | RunCommandAsync;
}): Promise<ClipboardMedia | null> {
  const env = options?.env ?? process.env;
  const platform = options?.platform ?? process.platform;
  const clip = options?.clipboard === undefined ? clipboard : options.clipboard;
  const run = options?.runCommand ?? runCommandAsync;

  // Termux on Android has no desktop clipboard; skip early rather than
  // churn through every fallback.
  if (env['TERMUX_VERSION'] !== undefined) return null;

  let image: ClipboardImage | null = null;
  if (platform === 'linux') {
    const wayland = isWaylandSession(env);
    const wsl = isWSL(env);

    if (wayland || wsl) {
      const fileMedia =
        (await readClipboardFileMediaViaWlPaste(run)) ?? (await readClipboardFileMediaViaXclip(run));
      if (fileMedia !== null) return fileMedia;
      image = (await readClipboardImageViaWlPaste(run)) ?? (await readClipboardImageViaXclip(run));
    }
    if (image === null && wsl) {
      image = await readClipboardImageViaPowerShell(run);
    }
    if (image === null && !wayland) {
      const nativeFileMedia = await readClipboardFileMediaViaNativeText(clip);
      if (nativeFileMedia.media !== null) return nativeFileMedia.media;
      if (nativeFileMedia.lookedFileLike) return null;
      image = await readClipboardImageViaNative(clip).catch(() => null);
    }
  } else if (platform === 'darwin') {
    // The osascript probe costs ~0.3 s per paste. Run it only when the
    // clipboard may hold file URLs: the native module lists no formats, or
    // lists a file-like one. Plain text and screenshots skip it.
    const formats = safeAvailableFormats(clip);
    const fileLike = formats.some(isFileLikeNativeFormat);
    let probeFailure: ClipboardMediaError | undefined;
    if (formats.length === 0 || fileLike) {
      let paths: string[] = [];
      try {
        paths = await readClipboardFilePathsViaMacOs(options?.runCommand);
      } catch (error) {
        probeFailure = new ClipboardMediaError('Could not read file URLs from the macOS clipboard.', { cause: error });
      }
      const media = await readMediaFromPaths(paths);
      if (media !== null) return media;
    }

    try {
      if (fileLike) {
        // Finder may also offer a preview icon; only consume the actual file.
        if (clip?.getText !== undefined) {
          return await readMediaFromPaths(parseClipboardPaths(await clip.getText()), probeFailure);
        }
      } else if (clip !== null) {
        image = await readClipboardImageViaNative(clip);
        if (image !== null || probeFailure === undefined) return image;
      }
    } catch (error) {
      if (error instanceof ClipboardMediaError) throw error;
      throw probeFailure ?? new ClipboardMediaError('Could not read the macOS clipboard.', { cause: error });
    }
    if (probeFailure !== undefined) throw probeFailure;
    return null;
  } else {
    const nativeFileMedia = await readClipboardFileMediaViaNativeText(clip);
    if (nativeFileMedia.media !== null) return nativeFileMedia.media;
    image = await readClipboardImageViaNative(clip).catch(() => null);
  }

  if (image === null) return null;
  if (!isSupportedImageMimeType(image.mimeType)) return null;
  return image;
}
