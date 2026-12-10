import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const SERVER_ROOT = path.resolve(__dirname, '..', '..');
export const WORKSPACE_ROOT = path.resolve(SERVER_ROOT, '..');

export const STORAGE_ROOT = process.env.STORAGE_ROOT
  ? path.resolve(process.env.STORAGE_ROOT)
  : path.join(WORKSPACE_ROOT, 'storage');
export const UPLOADS_DIR = path.join(STORAGE_ROOT, 'uploads');
export const TEMP_DIR = path.join(STORAGE_ROOT, 'temp');
export const EXPORTS_DIR = path.join(STORAGE_ROOT, 'exports');
export const MODELS_DIR = path.join(STORAGE_ROOT, 'models');
export const DATA_DIR = process.env.DATA_DIR
  ? path.resolve(process.env.DATA_DIR)
  : path.join(SERVER_ROOT, 'data');
export const DB_PATH = path.join(DATA_DIR, 'clipper.db');
export const YTDLP_COOKIES_PATH = path.join(DATA_DIR, 'ytdlp_cookies.txt');

export const ALLOWED_YTDLP_BROWSERS = new Set([
  'firefox',
  'chrome',
  'edge',
  'brave',
  'opera',
  'vivaldi'
]);

const isHostedEnv = Boolean(process.env.RENDER || process.env.NODE_ENV === 'production');
export const HOST = process.env.HOST || (isHostedEnv ? '0.0.0.0' : '127.0.0.1');
export const PORT = Number(process.env.PORT) || 4177;
export const ALLOWED_ORIGINS = new Set(
  String(process.env.ALLOWED_ORIGINS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean)
);

export const FFMPEG_PATH = process.env.FFMPEG_PATH || 'ffmpeg';
export const FFPROBE_PATH = process.env.FFPROBE_PATH || 'ffprobe';
export const PYTHON_PATH = process.env.PYTHON_PATH || 'python';
export const YTDLP_PATH = process.env.YTDLP_PATH || 'yt-dlp';

export const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 10 * 1024 * 1024 * 1024;
export const MAX_CONCURRENT_JOBS = Math.max(1, Number(process.env.MAX_CONCURRENT_JOBS) || 2);
export const FFMPEG_TIMEOUT_MS = Number(process.env.FFMPEG_TIMEOUT_MS) || 60 * 60 * 1000;

export const ALLOWED_VIDEO_EXTENSIONS = new Set([
  '.mp4',
  '.mov',
  '.mkv',
  '.avi',
  '.webm',
  '.m4v',
  '.mts',
  '.ts',
  '.flv',
  '.wmv'
]);

export const ASPECT_RATIOS = {
  '9:16': { width: 9, height: 16, label: '9:16 Vertical' },
  '16:9': { width: 16, height: 9, label: '16:9 Landscape' },
  '1:1': { width: 1, height: 1, label: '1:1 Square' },
  original: { width: null, height: null, label: 'Original' }
};

export const RESOLUTION_TARGETS = {
  '480p': 480,
  '720p': 720,
  '1080p': 1080,
  original: null
};

export const DEFAULT_SETTINGS = {
  defaultClipDuration: 30,
  preRollSeconds: 2.0,
  postRollSeconds: 2.0,
  minClipSpacingSeconds: 15,
  maxClipsPerVideo: 12,
  highlightSensitivity: 0.52,
  weights: {
    audioIntensity: 0.35,
    motionIntensity: 0.25,
    sceneChanges: 0.20,
    speechActivity: 0.10,
    audioVariation: 0.10
  },
  silenceThresholdDb: -36,
  minSilenceSeconds: 1.0,
  frameSampleRateFps: 2,
  processingThreads: Math.max(1, Math.min(os.cpus().length - 1, 8)),
  hardwareAcceleration: true,
  defaultExportAspectRatio: '9:16',
  defaultExportResolution: '1080p',
  defaultExportFormat: 'mp4',
  defaultExportBitrate: '6M',
  defaultExportFps: 'source',
  defaultOutputDir: EXPORTS_DIR,
  autoCleanupTemp: true,
  enableLocalSpeech: false,
  whisperModelName: 'ggml-tiny.en.bin',
  ytdlpCookieSource: 'none',
  ytdlpBrowser: 'firefox'
};
