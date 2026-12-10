import crypto from 'node:crypto';
import path from 'node:path';
import { extractThumbnail } from '../processors/videoProcessor.js';

function snapStartToNaturalBoundary(targetStart, minBound, maxBound, { silenceIntervals, speechSegments, sceneCuts }) {
  const searchRadius = 3.0;
  let best = targetStart;
  let bestDist = Infinity;

  // Priority 1: Snap start to beginning of a local Whisper sentence if available
  for (const seg of speechSegments || []) {
    if (seg.start >= minBound && seg.start <= maxBound) {
      const dist = Math.abs(seg.start - targetStart);
      if (dist <= searchRadius && dist < bestDist) {
        best = seg.start;
        bestDist = dist;
      }
    }
  }
  if (bestDist < Infinity) return best;

  // Priority 2: Snap start to the END of a silence interval (right before speech/action resumes)
  for (const iv of silenceIntervals || []) {
    if (iv.end >= minBound && iv.end <= maxBound) {
      const dist = Math.abs(iv.end - targetStart);
      if (dist <= searchRadius && dist < bestDist) {
        best = Math.max(minBound, iv.end - 0.15);
        bestDist = dist;
      }
    }
  }
  if (bestDist < Infinity) return best;

  // Priority 3: Snap to nearby camera cut
  for (const cut of sceneCuts || []) {
    if (cut.timestamp >= minBound && cut.timestamp <= maxBound) {
      const dist = Math.abs(cut.timestamp - targetStart);
      if (dist <= 1.25 && dist < bestDist) {
        best = cut.timestamp;
        bestDist = dist;
      }
    }
  }
  return best;
}

function snapEndToNaturalBoundary(targetEnd, minBound, maxBound, { silenceIntervals, speechSegments, sceneCuts }) {
  const searchRadius = 3.0;
  let best = targetEnd;
  let bestDist = Infinity;

  // Priority 1: Snap end right after a local Whisper sentence ends
  for (const seg of speechSegments || []) {
    if (seg.end >= minBound && seg.end <= maxBound) {
      const dist = Math.abs(seg.end - targetEnd);
      if (dist <= searchRadius && dist < bestDist) {
        best = Math.min(maxBound, seg.end + 0.15);
        bestDist = dist;
      }
    }
  }
  if (bestDist < Infinity) return best;

  // Priority 2: Snap end to the START of a silence interval (avoid cutting mid-word)
  for (const iv of silenceIntervals || []) {
    if (iv.start >= minBound && iv.start <= maxBound) {
      const dist = Math.abs(iv.start - targetEnd);
      if (dist <= searchRadius && dist < bestDist) {
        best = Math.min(maxBound, iv.start + 0.15);
        bestDist = dist;
      }
    }
  }
  if (bestDist < Infinity) return best;

  // Priority 3: Snap to nearby camera cut
  for (const cut of sceneCuts || []) {
    if (cut.timestamp >= minBound && cut.timestamp <= maxBound) {
      const dist = Math.abs(cut.timestamp - targetEnd);
      if (dist <= 1.25 && dist < bestDist) {
        best = cut.timestamp;
        bestDist = dist;
      }
    }
  }
  return best;
}

function formatClipLabel(index, startSec) {
  const mins = Math.floor(startSec / 60);
  const secs = Math.floor(startSec % 60);
  return `Highlight ${index + 1} (${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')})`;
}

export async function generateClips({
  project,
  candidates,
  silenceIntervals = [],
  speechSegments = [],
  sceneCuts = [],
  artifactsDir,
  settings = {},
  signal
}) {
  const videoDuration = Number(project.duration || 0);
  if (videoDuration <= 0.25) return [];

  const targetDuration = Math.max(4, Math.min(300, Number(settings.defaultClipDuration ?? 30)));
  const preRoll = Math.max(0, Number(settings.preRollSeconds ?? 2.0));
  const postRoll = Math.max(0, Number(settings.postRollSeconds ?? 2.0));
  const minSpacing = Math.max(2, Number(settings.minClipSpacingSeconds ?? 15));

  const effectiveTarget = Math.min(targetDuration, videoDuration);
  const generated = [];

  for (const cand of candidates) {
    // Bias highlight peak at ~42% into the clip + pre-roll/post-roll framing
    const coreStart = Math.max(0, cand.clusterStart - preRoll);
    const coreEnd = Math.min(videoDuration, cand.clusterEnd + postRoll);
    const coreSpan = Math.max(1, coreEnd - coreStart);

    let rawStart;
    let rawEnd;
    if (coreSpan >= effectiveTarget) {
      rawStart = Math.max(0, cand.peakTime - effectiveTarget * 0.42);
      rawEnd = Math.min(videoDuration, rawStart + effectiveTarget);
    } else {
      const remaining = effectiveTarget - coreSpan;
      rawStart = Math.max(0, coreStart - remaining * 0.45);
      rawEnd = Math.min(videoDuration, rawStart + effectiveTarget);
      if (rawEnd - rawStart < effectiveTarget) {
        rawStart = Math.max(0, rawEnd - effectiveTarget);
      }
    }

    // Snap boundaries gently to avoid chopping mid-speech
    let startTime = snapStartToNaturalBoundary(
      rawStart,
      Math.max(0, rawStart - 3.0),
      Math.min(cand.peakTime - 1.0, rawStart + 3.0),
      { silenceIntervals, speechSegments, sceneCuts }
    );
    let endTime = snapEndToNaturalBoundary(
      rawEnd,
      Math.max(cand.peakTime + 1.0, rawEnd - 3.0),
      Math.min(videoDuration, rawEnd + 3.0),
      { silenceIntervals, speechSegments, sceneCuts }
    );

    startTime = Number(Math.max(0, startTime).toFixed(2));
    endTime = Number(Math.min(videoDuration, endTime).toFixed(2));

    if (endTime - startTime < Math.min(3.0, videoDuration * 0.6)) {
      startTime = Number(Math.max(0, rawStart).toFixed(2));
      endTime = Number(Math.min(videoDuration, rawEnd).toFixed(2));
    }

    const duration = Number((endTime - startTime).toFixed(2));
    if (duration < 0.5) continue;

    // Deduplicate against already accepted clips so moments don't repeat
    const isDuplicate = generated.some((existing) => {
      const overlap = Math.max(0, Math.min(existing.endTime, endTime) - Math.max(existing.startTime, startTime));
      const overlapRatio = overlap / Math.max(1, Math.min(existing.duration, duration));
      const midExisting = (existing.startTime + existing.endTime) / 2;
      const midNew = (startTime + endTime) / 2;
      return overlap > 2.0 || overlapRatio > 0.15 || Math.abs(midExisting - midNew) < Math.min(minSpacing * 0.7, duration * 0.65);
    });
    if (isDuplicate) continue;

    const clipId = crypto.randomUUID();
    const thumbPath = artifactsDir ? path.join(artifactsDir, `thumb_${clipId}.jpg`) : null;

    // Collect optional transcript excerpt inside clip bounds
    const excerptParts = (speechSegments || [])
      .filter((s) => s.end >= startTime && s.start <= endTime && s.text)
      .map((s) => s.text);

    generated.push({
      id: clipId,
      projectId: project.id,
      title: formatClipLabel(generated.length, startTime),
      startTime,
      endTime,
      duration,
      peakTime: cand.peakTime,
      highlightScore: cand.score,
      scoreBreakdown: cand.breakdown,
      detectionReasons: cand.reasons,
      transcriptExcerpt: excerptParts.length ? excerptParts.join(' ') : null,
      thumbnailPath: thumbPath,
      aspectRatio: settings.defaultExportAspectRatio || '9:16',
      cropMode: 'auto',
      cropKeyframes: [],
      manualCropX: 0.5,
      manualCropY: 0.5,
      cropMargin: 0.08,
      playbackSpeed: 1.0
    });
  }

  // Extract thumbnails concurrently in bounded batches of 4
  if (artifactsDir && generated.length > 0) {
    const batchSize = 4;
    for (let i = 0; i < generated.length; i += batchSize) {
      const slice = generated.slice(i, i + batchSize);
      await Promise.all(
        slice.map(async (clip) => {
          if (!clip.thumbnailPath) return;
          const thumbTimestamp = Math.min(clip.endTime - 0.1, Math.max(clip.startTime, clip.peakTime));
          try {
            await extractThumbnail(project.sourcePath, thumbTimestamp, clip.thumbnailPath, signal);
          } catch (err) {
            if (err?.name === 'AbortError') throw err;
          }
        })
      );
    }
  }

  generated.sort((a, b) => b.highlightScore - a.highlightScore);
  return generated;
}
