import fs from 'node:fs/promises';
import { FFMPEG_PATH, FFPROBE_PATH, PYTHON_PATH, YTDLP_PATH } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

let cachedCore = null;
let pendingCore = null;
let cachedEncoders = null;
let pendingEncoders = null;
let cachedOptional = null;
let optionalCachedAt = 0;
let pendingOptional = null;

const PARTIAL_CACHE_TTL_MS = 60_000;

function parseFraction(rateStr) {
  if (!rateStr || rateStr === '0/0') return 0;
  const parts = String(rateStr).split('/');
  if (parts.length === 2) {
    const num = Number(parts[0]);
    const den = Number(parts[1]);
    return den > 0 ? num / den : 0;
  }
  const n = Number(rateStr);
  return Number.isFinite(n) ? n : 0;
}

function getEffectiveRotation(videoStream) {
  const tagRot = Number(videoStream?.tags?.rotate || 0);
  if (Number.isFinite(tagRot) && tagRot !== 0) return Math.abs(tagRot) % 360;
  const sideData = Array.isArray(videoStream?.side_data_list) ? videoStream.side_data_list : [];
  for (const item of sideData) {
    if (typeof item?.rotation === 'number' && item.rotation !== 0) {
      return Math.abs(item.rotation) % 360;
    }
  }
  return 0;
}

export async function probeVideo(filePath, signal) {
  const args = [
    '-v', 'quiet',
    '-print_format', 'json',
    '-show_format',
    '-show_streams',
    filePath
  ];

  const { stdout } = await spawnStreamingProcess(FFPROBE_PATH, args, {
    timeoutMs: 30_000,
    signal,
    maxStderrChars: 4000
  });

  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    throw new Error('Could not parse FFprobe output; the file may be corrupted or not a valid video.');
  }

  const streams = Array.isArray(parsed.streams) ? parsed.streams : [];
  const format = parsed.format || {};

  const videoStream = streams.find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  if (!videoStream) {
    throw new Error('No playable video stream found in file.');
  }

  const rawWidth = Number(videoStream.width || 0);
  const rawHeight = Number(videoStream.height || 0);
  if (rawWidth <= 0 || rawHeight <= 0) {
    throw new Error('Video stream has invalid dimensions.');
  }

  const rotation = getEffectiveRotation(videoStream);
  const swapped = rotation === 90 || rotation === 270;
  const width = swapped ? rawHeight : rawWidth;
  const height = swapped ? rawWidth : rawHeight;

  const duration = Number(format.duration || videoStream.duration || 0);
  if (!Number.isFinite(duration) || duration <= 0.25) {
    throw new Error('Video duration is missing, zero, or too short to process (< 0.25s).');
  }

  const avgFps = parseFraction(videoStream.avg_frame_rate);
  const rFps = parseFraction(videoStream.r_frame_rate);
  const fps = avgFps > 0 ? avgFps : (rFps > 0 ? rFps : 30);
  const isVfr = avgFps > 0 && rFps > 0 && Math.abs(avgFps - rFps) / Math.max(avgFps, rFps) > 0.03;

  const audioStreams = streams
    .filter((s) => s.codec_type === 'audio')
    .map((s, audioIndex) => ({
      streamIndex: s.index,
      audioIndex,
      codec: s.codec_name || 'unknown',
      channels: Number(s.channels || 0),
      sampleRate: Number(s.sample_rate || 0),
      language: s.tags?.language || 'und',
      title: s.tags?.title || `Track ${audioIndex + 1}`
    }));

  const stat = await fs.stat(filePath);

  return {
    duration: Number(duration.toFixed(3)),
    width,
    height,
    rawWidth,
    rawHeight,
    rotation,
    fps: Number(fps.toFixed(3)),
    isVfr,
    codec: videoStream.codec_name || 'unknown',
    bitrate: Number(format.bit_rate || videoStream.bit_rate || 0),
    fileSize: stat.size,
    formatName: format.format_name || '',
    hasAudio: audioStreams.length > 0,
    audioTracks: audioStreams
  };
}

export async function extractThumbnail(videoPath, timestampSec, outputPath, signal) {
  const safeTime = Math.max(0, Number(timestampSec) || 0).toFixed(3);
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-ss', safeTime,
    '-i', videoPath,
    '-frames:v', '1',
    '-vf', 'scale=640:-2',
    '-q:v', '3',
    '-y',
    outputPath
  ];
  await spawnStreamingProcess(FFMPEG_PATH, args, {
    timeoutMs: 30_000,
    signal
  });
}

async function testEncoder(encoderName) {
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-f', 'lavfi',
    '-i', 'color=black:s=256x256:d=0.1',
    '-frames:v', '2',
    '-c:v', encoderName,
    '-f', 'null',
    '-'
  ];
  try {
    await spawnStreamingProcess(FFMPEG_PATH, args, { timeoutMs: 15000 });
    return true;
  } catch {
    return false;
  }
}

async function probeCoreCapabilities(forceRefresh = false) {
  if (cachedCore && cachedCore.ffmpegOk && cachedCore.ffprobeOk && !forceRefresh) {
    return cachedCore;
  }
  if (pendingCore && !forceRefresh) return pendingCore;

  pendingCore = (async () => {
    try {
      const [ffmpegOk, ffprobeOk] = await Promise.all([
        spawnStreamingProcess(FFMPEG_PATH, ['-version'], { timeoutMs: 15000 }).then(() => true).catch(() => false),
        spawnStreamingProcess(FFPROBE_PATH, ['-version'], { timeoutMs: 15000 }).then(() => true).catch(() => false)
      ]);

      const nextCore = { ffmpegOk, ffprobeOk };
      cachedCore = (ffmpegOk && ffprobeOk) ? nextCore : null;
      return nextCore;
    } finally {
      pendingCore = null;
    }
  })();

  return pendingCore;
}

function probeEncoderCapabilities(forceRefresh = false, coreReadyPromise = null) {
  if (cachedEncoders && !forceRefresh) {
    return Promise.resolve(cachedEncoders);
  }
  if (pendingEncoders && !forceRefresh) return pendingEncoders;

  pendingEncoders = (async () => {
    try {
      const core = coreReadyPromise ? await coreReadyPromise.catch(() => null) : cachedCore;
      if (!core?.ffmpegOk) {
        return {
          hwEncoders: [],
          preferredHwEncoder: null,
          webmSupported: false
        };
      }

      let encoderListing = '';
      try {
        const res = await spawnStreamingProcess(FFMPEG_PATH, ['-hide_banner', '-encoders'], { timeoutMs: 15000 });
        encoderListing = res.stdout || '';
      } catch {
        encoderListing = '';
      }

      const hwCandidates = ['h264_nvenc', 'h264_amf', 'h264_qsv', 'h264_mf'].filter(
        (name) => !encoderListing || encoderListing.includes(name)
      );
      const vp9Compiled = !encoderListing || encoderListing.includes('libvpx-vp9');

      const [hwResults, vp9Ok] = await Promise.all([
        Promise.all(hwCandidates.map(async (enc) => ((await testEncoder(enc)) ? enc : null))),
        vp9Compiled ? testEncoder('libvpx-vp9') : Promise.resolve(false)
      ]);

      const hwEncoders = hwResults.filter(Boolean);
      const nextEncoders = {
        hwEncoders,
        preferredHwEncoder: hwEncoders[0] || null,
        webmSupported: vp9Ok
      };
      cachedEncoders = nextEncoders;
      return nextEncoders;
    } finally {
      pendingEncoders = null;
    }
  })();

  return pendingEncoders;
}

function getFreshOptionalSnapshot() {
  if (!cachedOptional) return null;
  const bothOk = cachedOptional.pythonOk && cachedOptional.ytdlpOk;
  if (bothOk || Date.now() - optionalCachedAt < PARTIAL_CACHE_TTL_MS) {
    return cachedOptional;
  }
  return null;
}

function probeOptionalCapabilities(forceRefresh = false, coreReadyPromise = null) {
  const existing = forceRefresh ? null : getFreshOptionalSnapshot();
  if (existing) return Promise.resolve(existing);
  if (pendingOptional && !forceRefresh) return pendingOptional;

  pendingOptional = (async () => {
    try {
      // Wait for fast core FFmpeg/FFprobe probes first so heavy Python/yt-dlp startups don't contend on cold boot
      if (coreReadyPromise) {
        await coreReadyPromise.catch(() => null);
      }

      const [pythonRes, ytdlpRes] = await Promise.all([
        spawnStreamingProcess(PYTHON_PATH, ['-c', 'import cv2, numpy; print(cv2.__version__)'], { timeoutMs: 25000 })
          .then((r) => r.stdout.trim())
          .catch(() => null),
        spawnStreamingProcess(YTDLP_PATH, ['--version'], { timeoutMs: 35000 })
          .then((r) => r.stdout.trim())
          .catch(() => spawnStreamingProcess(PYTHON_PATH, ['-m', 'yt_dlp', '--version'], { timeoutMs: 35000 })
            .then((r) => r.stdout.trim())
            .catch(() => null))
      ]);

      const opencvVersion = pythonRes || null;
      const pythonOk = Boolean(opencvVersion);
      const ytdlpVersion = ytdlpRes || null;
      const ytdlpOk = Boolean(ytdlpVersion);

      const nextOptional = {
        pythonOk,
        opencvVersion,
        ytdlpOk,
        ytdlpVersion
      };

      cachedOptional = nextOptional;
      optionalCachedAt = Date.now();
      return nextOptional;
    } finally {
      pendingOptional = null;
    }
  })();

  return pendingOptional;
}

export async function detectSystemCapabilities(forceRefresh = false, options = {}) {
  const { waitForEncoders = false, waitForOptional = false } = options || {};
  if (forceRefresh) {
    cachedCore = null;
    cachedEncoders = null;
    cachedOptional = null;
    optionalCachedAt = 0;
  }

  const corePromise = probeCoreCapabilities(forceRefresh);
  const encodersPromise = probeEncoderCapabilities(forceRefresh, corePromise);
  const optionalPromise = probeOptionalCapabilities(forceRefresh, corePromise);

  const core = await corePromise;
  const encoders = (waitForEncoders || waitForOptional)
    ? await encodersPromise
    : (cachedEncoders || { hwEncoders: [], preferredHwEncoder: null, webmSupported: false });
  let optional = waitForOptional ? await optionalPromise : getFreshOptionalSnapshot();
  if (!optional) {
    optional = {
      pythonOk: false,
      opencvVersion: null,
      ytdlpOk: false,
      ytdlpVersion: null
    };
  }

  const probingOptional = Boolean(pendingEncoders || pendingOptional);

  return {
    ...core,
    ...encoders,
    ...optional,
    visualEngine: optional.pythonOk ? 'opencv' : (core.ffmpegOk ? 'ffmpeg-fallback' : 'none'),
    probingOptional
  };
}
