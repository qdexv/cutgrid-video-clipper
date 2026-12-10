import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ASPECT_RATIOS, FFMPEG_PATH, PYTHON_PATH, RESOLUTION_TARGETS } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CROP_TRACKER_SCRIPT = path.resolve(__dirname, '../workers/cv_crop_tracker.py');

function makeEven(n) {
  const v = Math.max(2, Math.round(n));
  return v % 2 === 0 ? v : v - 1;
}

export async function analyzeClipCrop(videoPath, startTime, endTime, options = {}) {
  const { sceneCuts = [], margin = 0.08, width = 0, height = 0, signal } = options;
  const cutTimestamps = sceneCuts
    .map((c) => c.timestamp)
    .filter((t) => t > startTime && t < endTime);

  const args = [
    CROP_TRACKER_SCRIPT,
    '--video', videoPath,
    '--start', String(startTime),
    '--end', String(endTime),
    '--sample-fps', '3',
    '--margin', String(margin),
    '--width', String(width || 0),
    '--height', String(height || 0),
    '--ffmpeg', FFMPEG_PATH,
    '--cuts', JSON.stringify(cutTimestamps)
  ];

  try {
    const { stdout } = await spawnStreamingProcess(PYTHON_PATH, args, {
      timeoutMs: 120_000,
      signal
    });
    const parsed = JSON.parse(stdout.trim());
    if (Array.isArray(parsed.keyframes) && parsed.keyframes.length > 0) {
      return parsed.keyframes;
    }
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
  }

  return [{ t: 0, xNorm: 0.5, yNorm: 0.5, source: 'center' }];
}

export async function analyzeBatchClipCrops(videoPath, clips, options = {}) {
  if (!clips.length) return {};
  const { sceneCuts = [], width = 0, height = 0, signal, onProgress } = options;
  const cutTimestamps = sceneCuts.map((c) => c.timestamp);
  const payload = clips.map((c) => ({
    id: c.id,
    start: c.startTime,
    end: c.endTime,
    margin: c.cropMargin ?? 0.08
  }));

  const args = [
    CROP_TRACKER_SCRIPT,
    '--video', videoPath,
    '--batch-json', JSON.stringify(payload),
    '--sample-fps', '3',
    '--width', String(width || 0),
    '--height', String(height || 0),
    '--ffmpeg', FFMPEG_PATH,
    '--cuts', JSON.stringify(cutTimestamps)
  ];

  let resultMap = null;
  try {
    await spawnStreamingProcess(PYTHON_PATH, args, {
      timeoutMs: 180_000,
      signal,
      onStdoutLine: (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'progress' && onProgress) {
            onProgress(msg.completed, msg.total, msg.percent);
          } else if (msg.type === 'result') {
            resultMap = msg.results || {};
          }
        } catch {
          // ignore non-JSON line
        }
      }
    });
  } catch (err) {
    if (err?.name === 'AbortError') throw err;
  }

  return resultMap || {};
}

export function computeOutputGeometry(srcWidth, srcHeight, aspectRatioKey = '9:16', resolutionKey = '1080p') {
  const ratioSpec = ASPECT_RATIOS[aspectRatioKey] || ASPECT_RATIOS.original;
  let cropW = srcWidth;
  let cropH = srcHeight;

  if (ratioSpec.width && ratioSpec.height) {
    const targetRatio = ratioSpec.width / ratioSpec.height;
    const srcRatio = srcWidth / srcHeight;
    if (srcRatio > targetRatio) {
      // Source is wider than target: crop horizontally
      cropH = srcHeight;
      cropW = srcHeight * targetRatio;
    } else {
      // Source is taller than target: crop vertically
      cropW = srcWidth;
      cropH = srcWidth / targetRatio;
    }
  }

  cropW = Math.min(srcWidth, makeEven(cropW));
  cropH = Math.min(srcHeight, makeEven(cropH));

  // Output scaled dimensions
  const shortTarget = RESOLUTION_TARGETS[resolutionKey] ?? null;
  let outW = cropW;
  let outH = cropH;

  if (shortTarget) {
    const exactRatio = (ratioSpec.width && ratioSpec.height)
      ? (ratioSpec.width / ratioSpec.height)
      : (cropW / cropH);
    if (exactRatio <= 1) {
      outW = makeEven(shortTarget);
      outH = makeEven(shortTarget / exactRatio);
    } else {
      outH = makeEven(shortTarget);
      outW = makeEven(shortTarget * exactRatio);
    }
  }

  return {
    cropW,
    cropH,
    outW,
    outH
  };
}

export function buildCropFilterString({
  srcWidth,
  srcHeight,
  aspectRatio = '9:16',
  resolution = '1080p',
  cropMode = 'auto',
  cropKeyframes = [],
  manualCropX = 0.5,
  manualCropY = 0.5
}) {
  const { cropW, cropH, outW, outH } = computeOutputGeometry(srcWidth, srcHeight, aspectRatio, resolution);
  const maxOffsetX = Math.max(0, srcWidth - cropW);
  const maxOffsetY = Math.max(0, srcHeight - cropH);

  const centerToOffsetX = (xNorm) => Math.round(Math.max(0, Math.min(maxOffsetX, xNorm * srcWidth - cropW / 2)));
  const centerToOffsetY = (yNorm) => Math.round(Math.max(0, Math.min(maxOffsetY, yNorm * srcHeight - cropH / 2)));

  let xExpr;
  let yExpr;

  if (cropMode === 'center' || maxOffsetX <= 1) {
    xExpr = String(Math.round(maxOffsetX / 2));
  } else if (cropMode === 'manual' || !Array.isArray(cropKeyframes) || cropKeyframes.length === 0) {
    xExpr = String(centerToOffsetX(manualCropX));
  } else if (cropKeyframes.length === 1) {
    xExpr = String(centerToOffsetX(cropKeyframes[0].xNorm));
  } else {
    // Limit keyframe segments to keep filter string concise
    const pts = cropKeyframes.slice(0, 26);
    const buildSegmentExpr = (idx) => {
      const a = pts[idx];
      const b = pts[idx + 1];
      const pxA = centerToOffsetX(a.xNorm);
      const pxB = centerToOffsetX(b.xNorm);
      const dt = Math.max(0.05, Number((b.t - a.t).toFixed(3)));
      const slope = Number(((pxB - pxA) / dt).toFixed(3));
      const lerp = slope === 0 ? `${pxA}` : `(${pxA}+(${slope})*(t-${a.t.toFixed(3)}))`;
      if (idx === pts.length - 2) {
        return `if(lt(t,${b.t.toFixed(3)}),${lerp},${pxB})`;
      }
      return `if(lt(t,${b.t.toFixed(3)}),${lerp},${buildSegmentExpr(idx + 1)})`;
    };
    xExpr = `'clip(${buildSegmentExpr(0)},0,${maxOffsetX})'`;
  }

  if (cropMode === 'center' || maxOffsetY <= 1) {
    yExpr = String(Math.round(maxOffsetY / 2));
  } else if (cropMode === 'manual' || !Array.isArray(cropKeyframes) || cropKeyframes.length === 0) {
    yExpr = String(centerToOffsetY(manualCropY));
  } else {
    const avgY = cropKeyframes.reduce((s, k) => s + (k.yNorm ?? 0.5), 0) / cropKeyframes.length;
    yExpr = String(centerToOffsetY(avgY));
  }

  const filters = ['setpts=PTS-STARTPTS'];
  if (cropW !== srcWidth || cropH !== srcHeight) {
    filters.push(`crop=${cropW}:${cropH}:${xExpr}:${yExpr}`);
  }
  if (outW !== cropW || outH !== cropH) {
    filters.push(`scale=${outW}:${outH}:flags=lanczos`);
  }

  return {
    filterChain: filters.join(','),
    geometry: { cropW, cropH, outW, outH }
  };
}
