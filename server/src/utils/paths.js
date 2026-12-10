import fs from 'node:fs/promises';
import path from 'node:path';
import {
  ALLOWED_ORIGINS,
  ALLOWED_VIDEO_EXTENSIONS,
  EXPORTS_DIR,
  MODELS_DIR,
  STORAGE_ROOT,
  TEMP_DIR,
  UPLOADS_DIR
} from '../config/index.js';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function assertValidId(id, label = 'ID') {
  if (typeof id !== 'string' || !UUID_RE.test(id)) {
    const err = new Error(`Invalid ${label}`);
    err.statusCode = 400;
    throw err;
  }
  return id;
}

export function sanitizeFilename(name) {
  const base = path.basename(String(name || 'video'));
  return base.replace(/[^a-zA-Z0-9._-]/g, '_').slice(0, 120) || 'video';
}

export function validateVideoExtension(filename) {
  const ext = path.extname(String(filename || '')).toLowerCase();
  if (!ALLOWED_VIDEO_EXTENSIONS.has(ext)) {
    const err = new Error(`Unsupported video file format "${ext || 'unknown'}". Supported: ${[...ALLOWED_VIDEO_EXTENSIONS].join(', ')}`);
    err.statusCode = 400;
    throw err;
  }
  return ext;
}

export function isSubpath(parentDir, targetPath) {
  const resolvedParent = path.resolve(parentDir);
  const resolvedTarget = path.resolve(targetPath);
  if (resolvedTarget === resolvedParent) return true;
  const withSep = resolvedParent.endsWith(path.sep) ? resolvedParent : resolvedParent + path.sep;
  if (process.platform === 'win32') {
    return resolvedTarget.toLowerCase().startsWith(withSep.toLowerCase());
  }
  return resolvedTarget.startsWith(withSep);
}

export async function ensureStorageRoots() {
  await Promise.all([
    fs.mkdir(UPLOADS_DIR, { recursive: true }),
    fs.mkdir(TEMP_DIR, { recursive: true }),
    fs.mkdir(EXPORTS_DIR, { recursive: true }),
    fs.mkdir(MODELS_DIR, { recursive: true })
  ]);
}

export async function ensureProjectDirs(projectId) {
  assertValidId(projectId, 'projectId');
  const uploadDir = path.join(UPLOADS_DIR, projectId);
  const tempDir = path.join(TEMP_DIR, projectId);
  const exportDir = path.join(EXPORTS_DIR, projectId);
  await Promise.all([
    fs.mkdir(uploadDir, { recursive: true }),
    fs.mkdir(tempDir, { recursive: true }),
    fs.mkdir(exportDir, { recursive: true })
  ]);
  return { uploadDir, tempDir, exportDir };
}

export function resolveSafeStoragePath(targetPath) {
  const resolved = path.resolve(String(targetPath || ''));
  if (!isSubpath(STORAGE_ROOT, resolved)) {
    const err = new Error('Access denied: path outside managed storage root');
    err.statusCode = 403;
    throw err;
  }
  return resolved;
}

const BLOCKED_SYSTEM_PREFIXES = process.platform === 'win32'
  ? ['C:\\Windows', 'C:\\Program Files', 'C:\\Program Files (x86)']
  : ['/bin', '/sbin', '/usr', '/etc', '/var', '/System'];

export async function validateExportOutputDir(rawDir, fallbackDir = EXPORTS_DIR) {
  const candidate = rawDir && String(rawDir).trim() ? path.resolve(String(rawDir).trim()) : path.resolve(fallbackDir);
  for (const prefix of BLOCKED_SYSTEM_PREFIXES) {
    if (isSubpath(prefix, candidate)) {
      const err = new Error('Refusing to write exports into a protected system directory');
      err.statusCode = 400;
      throw err;
    }
  }
  await fs.mkdir(candidate, { recursive: true });
  return candidate;
}

export async function checkAvailableDiskSpace(targetDir, requiredBytes = 100 * 1024 * 1024) {
  try {
    const stats = await fs.statfs(targetDir);
    const availableBytes = Number(stats.bavail) * Number(stats.bsize);
    return {
      availableBytes,
      sufficient: availableBytes >= requiredBytes
    };
  } catch {
    return { availableBytes: null, sufficient: true };
  }
}

export async function removeDirSafe(dirPath) {
  if (!dirPath) return;
  const resolved = path.resolve(dirPath);
  if (!isSubpath(STORAGE_ROOT, resolved) || resolved === path.resolve(STORAGE_ROOT)) {
    throw new Error('Refusing to delete path outside managed project directory');
  }
  await fs.rm(resolved, { recursive: true, force: true });
}

export function isAllowedOrigin(origin, reqHost) {
  if (!origin) return true;
  if (/^https?:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)) return true;
  if (ALLOWED_ORIGINS.has(origin.toLowerCase())) return true;
  try {
    const parsed = new URL(origin);
    if (reqHost && parsed.host.toLowerCase() === reqHost.toLowerCase()) return true;
  } catch {
    return false;
  }
  return false;
}
