import fs from 'node:fs/promises';
import path from 'node:path';
import { EXPORTS_DIR, FFMPEG_PATH, FFMPEG_TIMEOUT_MS } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';
import { checkAvailableDiskSpace, sanitizeFilename, validateExportOutputDir } from '../utils/paths.js';
import { buildCropFilterString } from './cropProcessor.js';
import { detectSystemCapabilities } from './videoProcessor.js';

function buildAtempoChain(speed) {
  const s = Math.max(0.25, Math.min(4.0, Number(speed) || 1.0));
  if (Math.abs(s - 1.0) < 0.01) return null;
  const parts = [];
  let rem = s;
  while (rem > 2.0) {
    parts.push('atempo=2.0');
    rem /= 2.0;
  }
  while (rem < 0.5) {
    parts.push('atempo=0.5');
    rem /= 0.5;
  }
  parts.push(`atempo=${rem.toFixed(3)}`);
  return parts.join(',');
}

function buildFfmpegExportArgs({
  project,
  clip,
  outputPath,
  aspectRatio,
  resolution,
  format,
  bitrate,
  fps,
  encoder,
  threads
}) {
  const startTime = Math.max(0, Number(clip.startTime));
  const rawDuration = Math.max(0.25, Number(clip.endTime) - startTime);
  const speed = Math.max(0.5, Math.min(2.0, Number(clip.playbackSpeed || 1.0)));

  const { filterChain } = buildCropFilterString({
    srcWidth: project.width,
    srcHeight: project.height,
    aspectRatio,
    resolution,
    cropMode: clip.cropMode || 'auto',
    cropKeyframes: clip.cropKeyframes || [],
    manualCropX: clip.manualCropX ?? 0.5,
    manualCropY: clip.manualCropY ?? 0.5
  });

  const videoFilters = [filterChain];
  if (Math.abs(speed - 1.0) >= 0.01) {
    videoFilters.push(`setpts=${(1 / speed).toFixed(4)}*PTS`);
  }
  if (fps && fps !== 'source') {
    const targetFps = Math.max(12, Math.min(120, Number(fps) || 30));
    videoFilters.push(`fps=${targetFps}`);
  }
  videoFilters.push('format=yuv420p');

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-progress', 'pipe:1',
    '-ss', startTime.toFixed(3),
    '-t', rawDuration.toFixed(3),
    '-i', project.sourcePath,
    '-map', '0:v:0',
    '-vf', videoFilters.join(','),
    '-threads', String(Math.max(1, Number(threads) || 2))
  ];

  // Video codec
  if (format === 'webm') {
    args.push('-c:v', 'libvpx-vp9', '-b:v', bitrate || '4M', '-crf', '30', '-deadline', 'good', '-cpu-used', '2');
  } else if (encoder && encoder !== 'libx264') {
    args.push('-c:v', encoder, '-b:v', bitrate || '6M');
    if (encoder === 'h264_nvenc') {
      args.push('-preset', 'p4', '-rc', 'vbr');
    }
  } else {
    args.push('-c:v', 'libx264', '-preset', 'medium', '-b:v', bitrate || '6M', '-maxrate', bitrate || '6M', '-bufsize', '12M');
  }

  // Audio mapping & quality preservation
  if (project.hasAudio) {
    const audioMap = `0:a:${Math.max(0, Number(project.selectedAudioStream) || 0)}`;
    args.push('-map', audioMap);
    const atempo = buildAtempoChain(speed);
    if (atempo) {
      args.push('-af', `asetpts=PTS-STARTPTS,${atempo}`);
    } else {
      args.push('-af', 'asetpts=PTS-STARTPTS');
    }
    if (format === 'webm') {
      args.push('-c:a', 'libopus', '-b:a', '160k');
    } else {
      args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
    }
  } else {
    args.push('-an');
  }

  if (format === 'mp4') {
    args.push('-movflags', '+faststart');
  }

  args.push('-y', outputPath);
  return { args, expectedOutDuration: rawDuration / speed };
}

export async function exportClipToDisk({
  project,
  clip,
  exportId,
  options = {},
  settings = {},
  signal,
  onProgress
}) {
  const aspectRatio = options.aspectRatio || clip.aspectRatio || settings.defaultExportAspectRatio || '9:16';
  const resolution = options.resolution || settings.defaultExportResolution || '1080p';
  const format = (options.format || settings.defaultExportFormat || 'mp4').toLowerCase() === 'webm' ? 'webm' : 'mp4';
  const bitrate = options.bitrate || settings.defaultExportBitrate || '6M';
  const fps = String(options.fps || settings.defaultExportFps || 'source');
  const useHw = options.hardwareAcceleration !== undefined ? Boolean(options.hardwareAcceleration) : Boolean(settings.hardwareAcceleration);

  const baseDir = await validateExportOutputDir(options.outputDir || settings.defaultOutputDir, EXPORTS_DIR);
  const projectExportDir = path.join(baseDir, sanitizeFilename(project.name) || project.id);
  await fs.mkdir(projectExportDir, { recursive: true });

  const safeTitle = sanitizeFilename(clip.title).replace(/\.[^.]+$/, '');
  const safeRatio = aspectRatio.replace(':', 'x');
  const filename = `${safeTitle}_${safeRatio}_${resolution}_${exportId.slice(0, 8)}.${format}`;
  const outputPath = path.join(projectExportDir, filename);

  // Check disk space before running FFmpeg (require at least 150 MB free)
  const spaceCheck = await checkAvailableDiskSpace(projectExportDir, 150 * 1024 * 1024);
  if (!spaceCheck.sufficient) {
    throw new Error('Insufficient disk space in export output folder (< 150 MB available).');
  }

  const caps = await detectSystemCapabilities(false, { waitForEncoders: true });
  if (format === 'webm' && !caps.webmSupported) {
    throw new Error('WebM (libvpx-vp9) encoding is not supported by this FFmpeg binary.');
  }

  let chosenEncoder = 'libx264';
  if (format === 'webm') {
    chosenEncoder = 'libvpx-vp9';
  } else if (useHw && caps.preferredHwEncoder) {
    chosenEncoder = caps.preferredHwEncoder;
  }

  const runEncode = async (encoderName) => {
    const { args, expectedOutDuration } = buildFfmpegExportArgs({
      project,
      clip,
      outputPath,
      aspectRatio,
      resolution,
      format,
      bitrate,
      fps,
      encoder: encoderName,
      threads: settings.processingThreads
    });

    await spawnStreamingProcess(FFMPEG_PATH, args, {
      timeoutMs: FFMPEG_TIMEOUT_MS,
      signal,
      onStdoutLine: (line) => {
        if (line.startsWith('out_time_us=')) {
          const us = Number(line.split('=')[1] || 0);
          if (us > 0 && expectedOutDuration > 0 && onProgress) {
            const pct = Math.min(99, (us / 1_000_000 / expectedOutDuration) * 100);
            onProgress(pct);
          }
        }
      }
    });
  };

  try {
    await runEncode(chosenEncoder);
  } catch (err) {
    if (err?.name === 'AbortError') {
      await fs.rm(outputPath, { force: true }).catch(() => {});
      throw err;
    }
    // Automatic software fallback if hardware encoder failed at runtime
    if (format === 'mp4' && chosenEncoder !== 'libx264') {
      chosenEncoder = 'libx264';
      await runEncode('libx264');
    } else {
      await fs.rm(outputPath, { force: true }).catch(() => {});
      throw err;
    }
  }

  const stat = await fs.stat(outputPath);
  if (stat.size < 1024) {
    throw new Error('Export produced an empty or corrupted video file.');
  }

  return {
    filename,
    outputPath,
    aspectRatio,
    resolution,
    format,
    bitrate,
    fps,
    encoderUsed: chosenEncoder,
    fileSize: stat.size,
    duration: Number(((clip.endTime - clip.startTime) / (clip.playbackSpeed || 1)).toFixed(2))
  };
}
