import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FFMPEG_PATH, FFMPEG_TIMEOUT_MS, PYTHON_PATH } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CV_ANALYZER_SCRIPT = path.resolve(__dirname, '../workers/cv_analyzer.py');

function makeEven(n, minimum = 48) {
  const val = Math.max(minimum, Math.round(n));
  return val % 2 === 0 ? val : val - 1;
}

function buildGrayHistogram16(frame) {
  const hist = new Float64Array(16);
  const total = frame.length || 1;
  for (let i = 0; i < frame.length; i++) {
    hist[frame[i] >> 4] += 1;
  }
  for (let b = 0; b < 16; b++) {
    hist[b] /= total;
  }
  return hist;
}

function bhattacharyyaDistance(h1, h2) {
  let bc = 0;
  for (let i = 0; i < 16; i++) {
    bc += Math.sqrt(h1[i] * h2[i]);
  }
  return Math.sqrt(Math.max(0, 1 - Math.min(1, bc)));
}

/**
 * Pure-FFmpeg + Node grayscale rawvideo fallback when Python/OpenCV is unavailable
 * (e.g. Docker-free native Node hosts where headless cv2 cannot be installed).
 */
export async function runVisualAnalysisWithFfmpeg(videoPath, options = {}) {
  const {
    sampleFps = 2,
    duration = 0,
    width = 0,
    height = 0,
    threads = 2,
    signal,
    onProgress
  } = options;

  const fps = Math.max(0.5, Math.min(8, Number(sampleFps) || 2));
  const srcW = Number(width) > 0 ? Number(width) : 320;
  const srcH = Number(height) > 0 ? Number(height) : 180;
  const targetW = 160;
  const targetH = makeEven(srcH * (targetW / Math.max(1, srcW)), 48);
  const frameSize = targetW * targetH;
  const estDuration = Number(duration) > 0 ? Number(duration) : 1;
  const dt = 1 / fps;

  let carry = Buffer.alloc(0);
  let frameIdx = 0;
  let prevFrame = null;
  let prevHist = null;
  let lastCutT = -10;
  let lastProgressEmitT = -1;
  const samples = [];
  const sceneCuts = [];

  const processFrame = (frame) => {
    const tSec = frameIdx * dt;
    frameIdx += 1;

    const hist = buildGrayHistogram16(frame);
    let histDiff = 0;
    let madDiff = 0;
    let sceneScore = 0;
    let motionScore = 0;
    let motionCx = 0.5;
    let motionCy = 0.5;

    if (prevFrame && prevHist) {
      histDiff = bhattacharyyaDistance(prevHist, hist);

      let sumDiff = 0;
      let activePixels = 0;
      let weightSum = 0;
      let sumX = 0;
      let sumY = 0;

      for (let y = 0; y < targetH; y++) {
        const rowOffset = y * targetW;
        for (let x = 0; x < targetW; x++) {
          const idx = rowOffset + x;
          const diff = Math.abs(frame[idx] - prevFrame[idx]);
          sumDiff += diff;
          if (diff > 10) {
            activePixels += 1;
            weightSum += diff;
            sumX += x * diff;
            sumY += y * diff;
          }
        }
      }

      madDiff = sumDiff / (frameSize * 255);
      const activeRatio = activePixels / frameSize;
      sceneScore = Math.min(1, (histDiff * 0.8) + (madDiff * 1.1));
      motionScore = Math.min(1, (madDiff * 4.5) + (activeRatio * 0.7));

      if (weightSum > 0) {
        motionCx = sumX / weightSum / targetW;
        motionCy = sumY / weightSum / targetH;
      }

      const isHardCut = histDiff >= 0.36 || (histDiff >= 0.23 && madDiff >= 0.14);
      if (isHardCut && (tSec - lastCutT) >= 0.45) {
        lastCutT = tSec;
        sceneCuts.push({
          timestamp: Number(tSec.toFixed(3)),
          strength: Number(Math.min(1, Math.max(histDiff, sceneScore)).toFixed(4)),
          histDiff: Number(histDiff.toFixed(4)),
          luminanceDiff: Number(madDiff.toFixed(4))
        });
      }
    }

    samples.push({
      t: Number(tSec.toFixed(3)),
      sceneScore: Number(sceneScore.toFixed(4)),
      motionScore: Number(motionScore.toFixed(4)),
      motionCx: Number(motionCx.toFixed(4)),
      motionCy: Number(motionCy.toFixed(4))
    });

    prevFrame = Buffer.from(frame);
    prevHist = hist;

    if (onProgress && (tSec - lastProgressEmitT >= 1.0 || lastProgressEmitT < 0)) {
      lastProgressEmitT = tSec;
      const pct = Math.min(99.0, (tSec / estDuration) * 100.0);
      onProgress(Number(pct.toFixed(1)), Number(tSec.toFixed(2)), samples.length);
    }
  };

  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-threads', String(Math.max(1, Number(threads) || 2)),
    '-i', videoPath,
    '-vf', `fps=${fps},scale=${targetW}:${targetH}:flags=fast_bilinear`,
    '-pix_fmt', 'gray',
    '-f', 'rawvideo',
    'pipe:1'
  ];

  await spawnStreamingProcess(FFMPEG_PATH, args, {
    timeoutMs: FFMPEG_TIMEOUT_MS,
    signal,
    onStdoutChunk: (chunk) => {
      carry = carry.length > 0 ? Buffer.concat([carry, chunk]) : chunk;
      let offset = 0;
      while (offset + frameSize <= carry.length) {
        const frame = carry.subarray(offset, offset + frameSize);
        offset += frameSize;
        processFrame(frame);
      }
      carry = offset > 0 ? Buffer.from(carry.subarray(offset)) : carry;
    }
  });

  const binSize = 0.5;
  const actualDuration = Math.max(estDuration, samples.length > 0 ? samples[samples.length - 1].t : 0);
  const numBins = Math.max(1, Math.ceil(actualDuration / binSize));
  const bins = [];

  let sampleIdx = 0;
  let lastMotion = 0;
  let lastScene = 0;

  for (let b = 0; b < numBins; b++) {
    const bStart = b * binSize;
    const bEnd = (b + 1) * binSize;
    const bMotions = [];
    const bScenes = [];
    const bCx = [];
    const bCy = [];

    while (sampleIdx < samples.length && samples[sampleIdx].t < bEnd) {
      const s = samples[sampleIdx];
      if (s.t >= bStart - 1e-6) {
        bMotions.push(s.motionScore);
        bScenes.push(s.sceneScore);
        bCx.push(s.motionCx);
        bCy.push(s.motionCy);
      }
      sampleIdx += 1;
    }

    let mVal;
    let sVal;
    let cxVal;
    let cyVal;

    if (bMotions.length > 0) {
      const maxM = Math.max(...bMotions);
      const meanM = bMotions.reduce((acc, v) => acc + v, 0) / bMotions.length;
      mVal = maxM * 0.65 + meanM * 0.35;
      sVal = Math.max(...bScenes);
      cxVal = bCx.reduce((acc, v) => acc + v, 0) / bCx.length;
      cyVal = bCy.reduce((acc, v) => acc + v, 0) / bCy.length;
      lastMotion = mVal * 0.7;
      lastScene = sVal * 0.4;
    } else {
      mVal = lastMotion;
      sVal = lastScene;
      cxVal = 0.5;
      cyVal = 0.5;
      lastMotion *= 0.85;
      lastScene *= 0.5;
    }

    bins.push({
      t: Number(bStart.toFixed(3)),
      motion: Number(mVal.toFixed(4)),
      scene: Number(sVal.toFixed(4)),
      cx: Number(cxVal.toFixed(4)),
      cy: Number(cyVal.toFixed(4))
    });
  }

  return {
    type: 'result',
    duration: Number(actualDuration.toFixed(3)),
    sampledFrames: samples.length,
    sceneCuts,
    bins
  };
}

export async function runVisualAnalysis(videoPath, options = {}) {
  const {
    sampleFps = 2,
    duration = 0,
    width = 0,
    height = 0,
    threads = 2,
    signal,
    onProgress
  } = options;

  const args = [
    CV_ANALYZER_SCRIPT,
    '--video', videoPath,
    '--sample-fps', String(Math.max(0.5, Math.min(8, Number(sampleFps) || 2))),
    '--bin-size', '0.5',
    '--duration', String(duration || 0),
    '--width', String(width || 0),
    '--height', String(height || 0),
    '--threads', String(Math.max(1, Number(threads) || 2)),
    '--ffmpeg', FFMPEG_PATH
  ];

  let finalResult = null;

  try {
    await spawnStreamingProcess(PYTHON_PATH, args, {
      timeoutMs: FFMPEG_TIMEOUT_MS,
      signal,
      onStdoutLine: (line) => {
        try {
          const msg = JSON.parse(line);
          if (msg.type === 'progress' && onProgress) {
            onProgress(msg.percent, msg.processedSec, msg.sampledFrames);
          } else if (msg.type === 'result') {
            finalResult = msg;
          }
        } catch {
          // ignore non-JSON diagnostic lines
        }
      }
    });
  } catch (err) {
    if (err?.name === 'AbortError' || err?.code === 'ETIMEDOUT') {
      throw err;
    }
    return runVisualAnalysisWithFfmpeg(videoPath, options);
  }

  if (!finalResult) {
    return runVisualAnalysisWithFfmpeg(videoPath, options);
  }

  return finalResult;
}

export async function detectScenes(videoPath, options = {}) {
  const visual = options.precomputedVisual || (await runVisualAnalysis(videoPath, options));
  return {
    sceneCuts: visual.sceneCuts || [],
    sceneBins: (visual.bins || []).map((b) => ({
      t: b.t,
      sceneChange: b.scene
    }))
  };
}
