import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { ALLOWED_YTDLP_BROWSERS, DATA_DIR, MODELS_DIR, STORAGE_ROOT, TEMP_DIR, YTDLP_COOKIES_PATH } from '../config/index.js';
import { getAllSettings, updateSettings } from '../database/db.js';
import { getSpeechEngineStatus } from '../detectors/speechDetector.js';
import { detectSystemCapabilities } from '../processors/videoProcessor.js';
import { jobManager } from '../services/jobManager.js';
import { assertValidId, checkAvailableDiskSpace } from '../utils/paths.js';

const WHISPER_MODEL_CATALOG = {
  'ggml-tiny.en.bin': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.en.bin',
  'ggml-base.en.bin': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-base.en.bin',
  'ggml-tiny.bin': 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/ggml-tiny.bin'
};

export async function getYtdlpAuthStatus(settings = null) {
  const s = settings || getAllSettings();
  let hasCookiesFile = false;
  let cookiesUpdatedAt = null;
  try {
    const st = await fsp.stat(YTDLP_COOKIES_PATH);
    if (st.isFile() && st.size > 0) {
      hasCookiesFile = true;
      cookiesUpdatedAt = st.mtime.toISOString();
    }
  } catch {
    hasCookiesFile = false;
  }

  return {
    cookieSource: ['none', 'file', 'browser'].includes(s.ytdlpCookieSource) ? s.ytdlpCookieSource : 'none',
    browser: ALLOWED_YTDLP_BROWSERS.has(s.ytdlpBrowser) ? s.ytdlpBrowser : 'firefox',
    allowedBrowsers: [...ALLOWED_YTDLP_BROWSERS],
    hasCookiesFile,
    cookiesUpdatedAt
  };
}

export async function getSystemInfo(req, res) {
  const settings = getAllSettings();
  const [capabilities, speechEngine, ytdlpAuth, disk] = await Promise.all([
    detectSystemCapabilities(),
    getSpeechEngineStatus(settings),
    getYtdlpAuthStatus(settings),
    checkAvailableDiskSpace(STORAGE_ROOT, 0)
  ]);

  res.json({
    capabilities,
    speechEngine,
    ytdlpAuth,
    cpuCores: os.cpus().length,
    platform: process.platform,
    storageRoot: STORAGE_ROOT,
    availableDiskBytes: disk.availableBytes,
    activeJobs: jobManager.running.size,
    queuedJobs: jobManager.queue.length
  });
}

const stripControl = (val) => String(val ?? '').replace(/[\r\n\t\0]/g, '');

export function normalizeCookiesToNetscape(rawText) {
  const text = String(rawText || '').trim();
  if (!text || text.includes('\0')) {
    throw new Error('Invalid cookies input: expected Netscape cookies.txt or JSON cookie array.');
  }
  if (text.length > 2 * 1024 * 1024) {
    throw new Error('Cookies payload is too large (max 2 MB).');
  }

  if (text.startsWith('[') || text.startsWith('{')) {
    let parsed;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new Error('Invalid JSON cookie format.');
    }
    const items = Array.isArray(parsed) ? parsed : (Array.isArray(parsed?.cookies) ? parsed.cookies : null);
    if (!items || items.length === 0) {
      throw new Error('JSON cookie payload contains no cookies.');
    }

    const outLines = ['# Netscape HTTP Cookie File'];
    for (const c of items) {
      if (!c || typeof c !== 'object') continue;
      const domain = stripControl(c.domain).trim();
      const name = stripControl(c.name).trim();
      const value = stripControl(c.value);
      if (!domain || !name) continue;
      const includeSubdomains = domain.startsWith('.') || c.hostOnly === false ? 'TRUE' : 'FALSE';
      const cookiePath = stripControl(c.path || '/').trim() || '/';
      const secure = c.secure ? 'TRUE' : 'FALSE';
      const rawExp = Number(c.expirationDate ?? c.expiry ?? c.expires ?? 0);
      const expiry = Number.isFinite(rawExp) && rawExp > 0 ? Math.floor(rawExp) : 0;
      outLines.push([domain, includeSubdomains, cookiePath, secure, expiry, name, value].join('\t'));
    }

    if (outLines.length <= 1) {
      throw new Error('No valid cookie entries found in JSON payload.');
    }
    return `${outLines.join('\n')}\n`;
  }

  const lines = text.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const hasNetscapeHeader = lines.some((l) => /Netscape HTTP Cookie File|HTTP Cookie File/i.test(l));
  const hasTabCookieLine = lines.some((l) => !l.startsWith('#') && l.split('\t').length >= 7);
  if (!hasNetscapeHeader && !hasTabCookieLine) {
    throw new Error('Input does not look like a Netscape cookies.txt or JSON cookie export.');
  }
  return `${lines.join('\n')}\n`;
}

export async function uploadYtdlpCookies(req, res) {
  let raw = '';
  if (req.file?.buffer) {
    raw = req.file.buffer.toString('utf8');
  } else if (typeof req.body?.content === 'string') {
    raw = req.body.content;
  } else if (Array.isArray(req.body)) {
    raw = JSON.stringify(req.body);
  }

  let normalized;
  try {
    normalized = normalizeCookiesToNetscape(raw);
  } catch (err) {
    return res.status(400).json({ error: err.message });
  }

  await fsp.mkdir(DATA_DIR, { recursive: true });
  await fsp.writeFile(YTDLP_COOKIES_PATH, normalized, { encoding: 'utf8', mode: 0o600 });
  const updated = updateSettings({ ytdlpCookieSource: 'file' });
  const ytdlpAuth = await getYtdlpAuthStatus(updated);
  res.json({ uploaded: true, ytdlpAuth, settings: updated });
}

export async function clearYtdlpCookies(req, res) {
  await fsp.rm(YTDLP_COOKIES_PATH, { force: true }).catch(() => {});
  const current = getAllSettings();
  const updated = current.ytdlpCookieSource === 'file'
    ? updateSettings({ ytdlpCookieSource: 'none' })
    : current;
  const ytdlpAuth = await getYtdlpAuthStatus(updated);
  res.json({ cleared: true, ytdlpAuth, settings: updated });
}

export function getSettings(req, res) {
  res.json({ settings: getAllSettings() });
}

export async function putSettings(req, res) {
  const patch = { ...(req.body || {}) };
  if (patch.ytdlpCookieSource && !['none', 'file', 'browser'].includes(patch.ytdlpCookieSource)) {
    return res.status(400).json({ error: 'Invalid ytdlpCookieSource value.' });
  }
  if (patch.ytdlpBrowser && !ALLOWED_YTDLP_BROWSERS.has(patch.ytdlpBrowser)) {
    return res.status(400).json({ error: 'Unsupported browser for cookies-from-browser.' });
  }
  const updated = updateSettings(patch);
  const [speechEngine, ytdlpAuth] = await Promise.all([
    getSpeechEngineStatus(updated),
    getYtdlpAuthStatus(updated)
  ]);
  res.json({ settings: updated, speechEngine, ytdlpAuth });
}

export async function cleanupTempStorage(req, res) {
  let removed = 0;
  try {
    const entries = await fsp.readdir(TEMP_DIR, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.name === '.gitkeep') continue;
      // Skip folders belonging to currently active jobs
      const activeForFolder = [...jobManager.running.values()].some((r) => r.projectId === ent.name);
      if (activeForFolder) continue;
      await fsp.rm(path.join(TEMP_DIR, ent.name), { recursive: true, force: true });
      removed++;
    }
  } catch {
    // ignore missing temp dir
  }
  res.json({ cleanedEntries: removed });
}

export async function downloadLocalWhisperModel(req, res) {
  const modelName = String(req.body?.modelName || 'ggml-tiny.en.bin');
  const url = WHISPER_MODEL_CATALOG[modelName];
  if (!url) {
    return res.status(400).json({ error: `Unsupported model "${modelName}". Choose one of: ${Object.keys(WHISPER_MODEL_CATALOG).join(', ')}` });
  }

  await fsp.mkdir(MODELS_DIR, { recursive: true });
  const targetPath = path.join(MODELS_DIR, modelName);
  const tmpPath = `${targetPath}.downloading`;

  try {
    const response = await fetch(url);
    if (!response.ok || !response.body) {
      throw new Error(`HTTP ${response.status} downloading model`);
    }
    await pipeline(response.body, fs.createWriteStream(tmpPath));
    await fsp.rename(tmpPath, targetPath);
    updateSettings({ whisperModelName: modelName, enableLocalSpeech: true });
    const status = await getSpeechEngineStatus(getAllSettings());
    res.json({ downloaded: true, speechEngine: status });
  } catch (err) {
    await fsp.rm(tmpPath, { force: true }).catch(() => {});
    res.status(502).json({ error: `Offline or download error: ${err.message}. You can also place a .bin GGML model manually in ${MODELS_DIR}.` });
  }
}

export function subscribeGlobalEvents(req, res) {
  setupSse(res, 'global');
}

export function subscribeProjectEvents(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  setupSse(res, projectId);
}

function setupSse(res, channelKey) {
  res.writeHead(200, {
    'Content-Type': 'text/event-stream',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive'
  });
  res.write('event: connected\ndata: {"ok":true}\n\n');

  const unsubscribe = jobManager.subscribe(channelKey, res);
  const heartbeat = setInterval(() => {
    try {
      res.write(': ping\n\n');
    } catch {
      clearInterval(heartbeat);
    }
  }, 15_000);

  res.on('close', () => {
    clearInterval(heartbeat);
    unsubscribe();
  });
}
