import dns from 'node:dns/promises';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import net from 'node:net';
import path from 'node:path';
import {
  ALLOWED_VIDEO_EXTENSIONS,
  ALLOWED_YTDLP_BROWSERS,
  FFMPEG_TIMEOUT_MS,
  MAX_UPLOAD_BYTES,
  PYTHON_PATH,
  YTDLP_COOKIES_PATH,
  YTDLP_PATH
} from '../config/index.js';
import { getAllSettings } from '../database/db.js';
import { detectSystemCapabilities } from '../processors/videoProcessor.js';
import { spawnStreamingProcess } from '../utils/exec.js';
import { sanitizeFilename } from '../utils/paths.js';

const DIRECT_VIDEO_MIME_EXT = {
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'video/quicktime': '.mov',
  'video/x-matroska': '.mkv',
  'video/x-msvideo': '.avi',
  'video/x-flv': '.flv',
  'video/mp2t': '.ts'
};

export function isPrivateOrLocalIp(ip) {
  const version = net.isIP(ip);
  if (version === 4) {
    const parts = ip.split('.').map(Number);
    if (parts.length !== 4 || parts.some((n) => Number.isNaN(n))) return true;
    const [a, b] = parts;
    if (a === 0 || a === 10 || a === 127) return true;
    if (a === 169 && b === 254) return true;
    if (a === 172 && b >= 16 && b <= 31) return true;
    if (a === 192 && b === 168) return true;
    if (a === 100 && b >= 64 && b <= 127) return true;
    if (a >= 224) return true; // multicast/reserved
    return false;
  }
  if (version === 6) {
    const norm = ip.toLowerCase();
    if (norm === '::' || norm === '::1') return true;
    if (norm.startsWith('fe80:') || norm.startsWith('fc') || norm.startsWith('fd')) return true;
    if (norm.startsWith('::ffff:')) {
      return isPrivateOrLocalIp(norm.slice(7));
    }
    return false;
  }
  return true;
}

export async function validateExternalVideoUrl(rawUrl, options = {}) {
  const { allowPrivateForTest = false } = options;
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    const err = new Error('Please enter a valid http:// or https:// video URL.');
    err.statusCode = 400;
    throw err;
  }

  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    const err = new Error('Only http:// and https:// video links are supported.');
    err.statusCode = 400;
    throw err;
  }

  if (parsed.username || parsed.password) {
    const err = new Error('URLs containing embedded credentials are not allowed.');
    err.statusCode = 400;
    throw err;
  }

  const host = parsed.hostname.toLowerCase();
  if (!allowPrivateForTest) {
    if (host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) {
      const err = new Error('Localhost and internal network URLs are blocked.');
      err.statusCode = 400;
      throw err;
    }

    if (net.isIP(host)) {
      if (isPrivateOrLocalIp(host)) {
        const err = new Error('Private or loopback IP addresses are blocked.');
        err.statusCode = 400;
        throw err;
      }
    } else {
      let resolved;
      try {
        resolved = await dns.lookup(host, { all: true });
      } catch {
        const err = new Error(`Could not resolve hostname "${host}".`);
        err.statusCode = 400;
        throw err;
      }
      if (!resolved.length || resolved.some((entry) => isPrivateOrLocalIp(entry.address))) {
        const err = new Error('URL resolves to a private or blocked IP address.');
        err.statusCode = 400;
        throw err;
      }
    }
  }

  return parsed;
}

function resolveDirectExtension(urlObj, contentType) {
  const mimeBase = String(contentType || '').split(';')[0].trim().toLowerCase();
  if (DIRECT_VIDEO_MIME_EXT[mimeBase]) return DIRECT_VIDEO_MIME_EXT[mimeBase];
  const urlExt = path.extname(urlObj.pathname || '').toLowerCase();
  if (ALLOWED_VIDEO_EXTENSIONS.has(urlExt)) return urlExt;
  return '.mp4';
}

async function tryDirectStreamDownload(parsedUrl, destDir, { signal, onProgress, allowPrivateForTest = false }) {
  // Follow redirects manually so every redirect target is SSRF-checked
  let currentUrl = parsedUrl;
  let response = null;

  for (let hop = 0; hop < 5; hop++) {
    response = await fetch(currentUrl.toString(), {
      method: 'GET',
      redirect: 'manual',
      signal
    });

    if (response.status >= 300 && response.status < 400) {
      const location = response.headers.get('location');
      await response.body?.cancel().catch(() => {});
      if (!location) throw new Error('Redirect response missing Location header.');
      const nextUrl = new URL(location, currentUrl);
      currentUrl = await validateExternalVideoUrl(nextUrl.toString(), { allowPrivateForTest });
      continue;
    }
    break;
  }

  if (!response || !response.ok || !response.body) {
    await response?.body?.cancel().catch(() => {});
    return { handled: false, status: response?.status || 0 };
  }

  const contentType = String(response.headers.get('content-type') || '').toLowerCase();
  const urlExt = path.extname(currentUrl.pathname || '').toLowerCase();
  const isDirectMedia = contentType.startsWith('video/')
    || (contentType.startsWith('application/octet-stream') && ALLOWED_VIDEO_EXTENSIONS.has(urlExt));

  if (!isDirectMedia) {
    await response.body.cancel().catch(() => {});
    return { handled: false, contentType };
  }

  const contentLen = Number(response.headers.get('content-length') || 0);
  if (contentLen > MAX_UPLOAD_BYTES) {
    await response.body.cancel().catch(() => {});
    throw new Error(`Remote video exceeds maximum upload size (${Math.round(MAX_UPLOAD_BYTES / (1024 ** 3))} GB).`);
  }

  const ext = resolveDirectExtension(currentUrl, contentType);
  const outPath = path.join(destDir, `source${ext}`);
  const fileStream = fs.createWriteStream(outPath);

  let downloadedBytes = 0;
  const reader = response.body.getReader();

  try {
    while (true) {
      if (signal?.aborted) {
        throw new DOMException('Aborted', 'AbortError');
      }
      const { done, value } = await reader.read();
      if (done) break;
      if (!value) continue;

      downloadedBytes += value.byteLength;
      if (downloadedBytes > MAX_UPLOAD_BYTES) {
        throw new Error('Remote video stream exceeded maximum allowed size.');
      }

      if (!fileStream.write(value)) {
        await new Promise((resolve) => fileStream.once('drain', resolve));
      }

      if (onProgress) {
        const pct = contentLen > 0 ? Math.min(99, (downloadedBytes / contentLen) * 100) : 0;
        onProgress(pct, downloadedBytes, contentLen || null);
      }
    }
    await new Promise((resolve, reject) => {
      fileStream.end((err) => (err ? reject(err) : resolve()));
    });
  } catch (err) {
    fileStream.destroy();
    await fsp.rm(outPath, { force: true }).catch(() => {});
    throw err;
  }

  const rawBase = path.basename(currentUrl.pathname || '') || 'linked_video';
  const cleanTitle = sanitizeFilename(rawBase.replace(/\.[^.]+$/, '')) || 'Linked Video';
  return {
    handled: true,
    filePath: outPath,
    filename: `source${ext}`,
    title: cleanTitle
  };
}

export function parseYtDlpProgressLine(line) {
  const pctMatch = /\[download\]\s+(\d+(?:\.\d+)?)%/.exec(line);
  if (!pctMatch) return null;
  const percent = Math.max(0, Math.min(100, Number(pctMatch[1])));
  const etaMatch = /ETA\s+([0-9:]+)/.exec(line);
  return { percent, etaText: etaMatch ? etaMatch[1] : null };
}

export function buildYtDlpAuthArgs(settings = {}, hasCookiesFile = false) {
  const source = settings.ytdlpCookieSource || 'none';
  if (source === 'file' && hasCookiesFile) {
    return ['--cookies', YTDLP_COOKIES_PATH];
  }
  if (source === 'browser' && ALLOWED_YTDLP_BROWSERS.has(settings.ytdlpBrowser)) {
    return ['--cookies-from-browser', settings.ytdlpBrowser];
  }
  return ['--no-cookies'];
}

async function downloadWithYtDlp(parsedUrl, destDir, { signal, onProgress, settings }) {
  const caps = await detectSystemCapabilities(false, { waitForOptional: true });
  const useModuleFallback = !caps.ytdlpOk;
  const effectiveSettings = settings || getAllSettings();

  let hasCookiesFile = false;
  try {
    const st = await fsp.stat(YTDLP_COOKIES_PATH);
    hasCookiesFile = st.isFile() && st.size > 0;
  } catch {
    hasCookiesFile = false;
  }

  const authArgs = buildYtDlpAuthArgs(effectiveSettings, hasCookiesFile);

  const ytdlpArgs = [
    '--no-playlist',
    '--no-exec',
    '--no-simulate',
    '--js-runtimes', `node:${process.execPath}`,
    ...authArgs,
    '--max-filesize', '10G',
    '--newline',
    '--progress',
    '--print', 'before_dl:__CLIPPER_TITLE__:%(title)s',
    '--format', 'bv*[vcodec^=avc][ext=mp4]+ba[ext=m4a]/bv*[vcodec!=av01][ext=mp4]+ba[ext=m4a]/bv*[ext=mp4]+ba[ext=m4a]/b[ext=mp4]/bv*+ba/b',
    '--merge-output-format', 'mp4/mkv/webm',
    '-P', destDir,
    '-o', 'source.%(ext)s',
    parsedUrl.toString()
  ];

  const cmd = useModuleFallback ? PYTHON_PATH : YTDLP_PATH;
  const args = useModuleFallback ? ['-m', 'yt_dlp', ...ytdlpArgs] : ytdlpArgs;

  let extractedTitle = '';

  try {
    await spawnStreamingProcess(cmd, args, {
      timeoutMs: FFMPEG_TIMEOUT_MS,
      signal,
      onStdoutLine: (line) => {
        if (line.startsWith('__CLIPPER_TITLE__:')) {
          extractedTitle = line.slice('__CLIPPER_TITLE__:'.length).trim();
          return;
        }
        const prog = parseYtDlpProgressLine(line);
        if (prog && onProgress) {
          onProgress(prog.percent, null, null, prog.etaText);
        }
      },
      onStderrLine: (line) => {
        const prog = parseYtDlpProgressLine(line);
        if (prog && onProgress) {
          onProgress(prog.percent, null, null, prog.etaText);
        }
      }
    });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      throw new Error('yt-dlp is not installed on this system for webpage video links. Direct .mp4/.webm/.mov links still work.');
    }
    const rawMsg = String(err?.stderr || err?.message || '');
    if (/could not copy .*cookie|dpapi|failed to decrypt/i.test(rawMsg)) {
      throw new Error(
        'Selected browser cookie database is locked or encrypted while the browser is running on Windows. Close that browser and retry, or upload a cookies.txt file under Link Authentication.'
      );
    }
    if (/sign in to confirm/i.test(rawMsg)) {
      throw new Error(
        'YouTube requested account authentication ("Sign in to confirm you\'re not a bot"). Upload your signed-in cookies.txt file or select an authenticated browser under Link Authentication in Import Video / Settings, then retry.'
      );
    }
    throw err;
  }

  const files = await fsp.readdir(destDir);
  const candidate = files.find((f) => f.startsWith('source.') && ALLOWED_VIDEO_EXTENSIONS.has(path.extname(f).toLowerCase()));
  if (!candidate) {
    throw new Error('Could not locate downloaded video file from link.');
  }

  return {
    filePath: path.join(destDir, candidate),
    filename: candidate,
    title: extractedTitle || sanitizeFilename(parsedUrl.hostname)
  };
}

export async function downloadVideoFromUrl(rawUrl, destDir, options = {}) {
  const { signal, onProgress, allowPrivateForTest = false, settings = null } = options;
  const parsedUrl = await validateExternalVideoUrl(rawUrl, { allowPrivateForTest });

  const direct = await tryDirectStreamDownload(parsedUrl, destDir, {
    signal,
    onProgress,
    allowPrivateForTest
  });

  if (direct.handled) {
    return direct;
  }

  return downloadWithYtDlp(parsedUrl, destDir, { signal, onProgress, settings });
}
