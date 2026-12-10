import { FFMPEG_PATH, FFMPEG_TIMEOUT_MS } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

const SILENCE_START_RE = /silence_start:\s*(-?\d+(?:\.\d+)?)/;
const SILENCE_END_RE = /silence_end:\s*(-?\d+(?:\.\d+)?)\s*\|\s*silence_duration:\s*(-?\d+(?:\.\d+)?)/;

export async function detectSilence(videoPath, options = {}) {
  const {
    hasAudio = true,
    audioStreamIndex = 0,
    duration = 0,
    noiseThresholdDb = -36,
    minSilenceDuration = 1.0,
    audioBins = [],
    signal
  } = options;

  if (!hasAudio) {
    return {
      silenceIntervals: [],
      deadZones: [],
      speechPausePoints: []
    };
  }

  // Adapt threshold gently if noise floor is higher or lower than default
  let effectiveDb = Number(noiseThresholdDb) || -36;
  if (audioBins.length > 10) {
    const activeDbs = audioBins.map((b) => b.dbfs).filter((v) => v > -85).sort((a, b) => a - b);
    if (activeDbs.length > 4) {
      const p20 = activeDbs[Math.floor(activeDbs.length * 0.20)];
      const p75 = activeDbs[Math.floor(activeDbs.length * 0.75)];
      // Ensure silence threshold sits strictly below normal speaking range (p75)
      if (p75 > -48) {
        effectiveDb = Math.max(-54, Math.min(-24, Math.min(effectiveDb, p75 - 12, p20 + 4)));
      }
    }
  }

  const mapSpec = `0:a:${Math.max(0, Number(audioStreamIndex) || 0)}`;
  const filter = `silencedetect=noise=${effectiveDb.toFixed(1)}dB:d=${Math.max(0.3, minSilenceDuration)}`;
  const args = [
    '-hide_banner',
    '-i', videoPath,
    '-vn',
    '-map', mapSpec,
    '-af', filter,
    '-f', 'null',
    '-'
  ];

  const intervals = [];
  let pendingStart = null;

  await spawnStreamingProcess(FFMPEG_PATH, args, {
    timeoutMs: FFMPEG_TIMEOUT_MS,
    signal,
    onStderrLine: (line) => {
      const startMatch = SILENCE_START_RE.exec(line);
      if (startMatch) {
        pendingStart = Math.max(0, Number(startMatch[1]));
        return;
      }
      const endMatch = SILENCE_END_RE.exec(line);
      if (endMatch) {
        const end = Math.max(0, Number(endMatch[1]));
        const dur = Math.max(0, Number(endMatch[2]));
        const start = pendingStart !== null ? pendingStart : Math.max(0, end - dur);
        intervals.push({
          start: Number(start.toFixed(3)),
          end: Number(end.toFixed(3)),
          duration: Number(dur.toFixed(3))
        });
        pendingStart = null;
      }
    }
  });

  if (pendingStart !== null && duration > pendingStart + 0.3) {
    intervals.push({
      start: Number(pendingStart.toFixed(3)),
      end: Number(duration.toFixed(3)),
      duration: Number((duration - pendingStart).toFixed(3))
    });
  }

  const deadZones = intervals.filter((iv) => iv.duration >= 2.5);
  const speechPausePoints = intervals.map((iv) => Number(((iv.start + iv.end) / 2).toFixed(3)));

  return {
    thresholdDb: Number(effectiveDb.toFixed(1)),
    silenceIntervals: intervals,
    deadZones,
    speechPausePoints
  };
}
