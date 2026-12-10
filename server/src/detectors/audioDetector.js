import fs from 'node:fs/promises';
import { FFMPEG_PATH, FFMPEG_TIMEOUT_MS } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

const SAMPLE_RATE = 16000;
const BIN_SECONDS = 0.5;
const SAMPLES_PER_BIN = Math.round(SAMPLE_RATE * BIN_SECONDS); // 8000 samples

// 2nd-order Butterworth bandpass coefficients for 300 Hz - 3400 Hz @ 16000 Hz
// Computed via bilinear transform (high-pass 300 Hz cascaded with low-pass 3400 Hz)
const HP_B0 = 0.920042;
const HP_B1 = -1.840084;
const HP_B2 = 0.920042;
const HP_A1 = -1.833703;
const HP_A2 = 0.846465;

const LP_B0 = 0.230037;
const LP_B1 = 0.460074;
const LP_B2 = 0.230037;
const LP_A1 = -0.354728;
const LP_A2 = 0.274876;

function computeMedian(arr) {
  if (!arr.length) return 0;
  const sorted = [...arr].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

export async function analyzeAudioTrack(videoPath, options = {}) {
  const {
    hasAudio = true,
    audioStreamIndex = 0,
    duration = 0,
    waveformOutPath = null,
    signal,
    onProgress
  } = options;

  const totalBinsExpected = Math.max(1, Math.ceil((duration || 1) / BIN_SECONDS));

  if (!hasAudio) {
    const emptyBins = Array.from({ length: totalBinsExpected }, (_, i) => ({
      t: Number((i * BIN_SECONDS).toFixed(3)),
      rms: 0,
      dbfs: -96,
      peak: 0,
      speechEnergy: 0,
      speechActivity: 0,
      audioIntensity: 0,
      audioVariation: 0
    }));
    if (waveformOutPath) {
      await fs.writeFile(waveformOutPath, JSON.stringify({ duration, peaks: [] }));
    }
    return {
      hasAudio: false,
      binSeconds: BIN_SECONDS,
      bins: emptyBins,
      waveformPeaks: [],
      noiseFloorDb: -96
    };
  }

  const mapSpec = `0:a:${Math.max(0, Number(audioStreamIndex) || 0)}`;
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', videoPath,
    '-vn',
    '-map', mapSpec,
    '-ac', '1',
    '-ar', String(SAMPLE_RATE),
    '-f', 's16le',
    'pipe:1'
  ];

  const bins = [];
  let remainderByte = null;

  // Streaming per-bin accumulators (zero giant audio buffers in RAM)
  let sampleInBin = 0;
  let sumSq = 0;
  let peakAbs = 0;
  let speechSumSq = 0;
  let zcrCount = 0;
  let prevSign = 0;

  // 8 sub-bins (62.5 ms each) inside each 0.5 s bin for syllabic speech modulation
  const SUB_COUNT = 8;
  const SUB_SIZE = SAMPLES_PER_BIN / SUB_COUNT;
  let subSumSq = 0;
  let subIdx = 0;
  const subEnergies = new Float64Array(SUB_COUNT);

  // Biquad state
  let hpX1 = 0, hpX2 = 0, hpY1 = 0, hpY2 = 0;
  let lpX1 = 0, lpX2 = 0, lpY1 = 0, lpY2 = 0;

  // High-resolution waveform buckets (target ~1600 buckets across total duration)
  const rawWaveformMin = [];
  const rawWaveformMax = [];
  let wfMin = 0;
  let wfMax = 0;
  let wfCount = 0;
  const totalExpectedSamples = Math.max(SAMPLE_RATE, Math.round((duration || 60) * SAMPLE_RATE));
  const samplesPerWfBucket = Math.max(256, Math.floor(totalExpectedSamples / 1600));

  const flushBin = () => {
    if (sampleInBin === 0) return;
    const count = sampleInBin;
    const rms = Math.sqrt(sumSq / count);
    const dbfs = rms > 1e-6 ? Math.max(-96, 20 * Math.log10(rms)) : -96;
    const speechRms = Math.sqrt(speechSumSq / count);
    const zcr = zcrCount / count;

    if (subIdx < SUB_COUNT && sampleInBin % SUB_SIZE > 0) {
      subEnergies[subIdx] = Math.sqrt(subSumSq / (sampleInBin % SUB_SIZE));
    }

    // Coefficient of variation across 62.5ms syllables indicates speech cadence
    let subMean = 0;
    for (let k = 0; k < SUB_COUNT; k++) subMean += subEnergies[k];
    subMean /= SUB_COUNT;
    let subVar = 0;
    for (let k = 0; k < SUB_COUNT; k++) {
      const diff = subEnergies[k] - subMean;
      subVar += diff * diff;
    }
    const subCv = subMean > 1e-5 ? Math.sqrt(subVar / SUB_COUNT) / subMean : 0;

    // Speech likelihood score from band energy, human ZCR range (0.02..0.28), and syllabic modulation
    const zcrMatch = zcr >= 0.015 && zcr <= 0.30 ? 1.0 : Math.max(0, 1.0 - Math.abs(zcr - 0.15) * 3.0);
    const modScore = Math.min(1.0, subCv / 0.9);
    const speechBandRatio = rms > 1e-5 ? Math.min(1.0, speechRms / rms) : 0;
    const speechLevel = Math.max(0, Math.min(1, (dbfs + 50) / 36));
    const speechActivity = Number((speechLevel * (0.45 * speechBandRatio + 0.35 * modScore + 0.20 * zcrMatch)).toFixed(4));

    const binIndex = bins.length;
    bins.push({
      t: Number((binIndex * BIN_SECONDS).toFixed(3)),
      rms: Number(rms.toFixed(6)),
      dbfs: Number(dbfs.toFixed(2)),
      peak: Number(peakAbs.toFixed(5)),
      speechEnergy: Number(speechRms.toFixed(6)),
      speechActivity,
      audioIntensity: 0,
      audioVariation: 0
    });

    sampleInBin = 0;
    sumSq = 0;
    peakAbs = 0;
    speechSumSq = 0;
    zcrCount = 0;
    subSumSq = 0;
    subIdx = 0;
    subEnergies.fill(0);

    if (onProgress && binIndex % 20 === 0) {
      const pct = Math.min(98, (binIndex / totalBinsExpected) * 100);
      onProgress(pct, binIndex * BIN_SECONDS);
    }
  };

  await spawnStreamingProcess(FFMPEG_PATH, args, {
    timeoutMs: FFMPEG_TIMEOUT_MS,
    signal,
    onStdoutChunk: (chunk) => {
      let buf = chunk;
      if (remainderByte !== null) {
        buf = Buffer.concat([Buffer.from([remainderByte]), chunk]);
        remainderByte = null;
      }
      if (buf.length % 2 === 1) {
        remainderByte = buf[buf.length - 1];
        buf = buf.subarray(0, buf.length - 1);
      }

      const len = buf.length;
      for (let i = 0; i < len; i += 2) {
        const sample = buf.readInt16LE(i) / 32768.0;
        const absVal = sample < 0 ? -sample : sample;

        sumSq += sample * sample;
        if (absVal > peakAbs) peakAbs = absVal;

        const sign = sample >= 0 ? 1 : -1;
        if (prevSign !== 0 && sign !== prevSign) zcrCount++;
        prevSign = sign;

        // Bandpass filter (HP -> LP)
        const hpY = HP_B0 * sample + HP_B1 * hpX1 + HP_B2 * hpX2 - HP_A1 * hpY1 - HP_A2 * hpY2;
        hpX2 = hpX1; hpX1 = sample;
        hpY2 = hpY1; hpY1 = hpY;

        const lpY = LP_B0 * hpY + LP_B1 * lpX1 + LP_B2 * lpX2 - LP_A1 * lpY1 - LP_A2 * lpY2;
        lpX2 = lpX1; lpX1 = hpY;
        lpY2 = lpY1; lpY1 = lpY;

        speechSumSq += lpY * lpY;
        subSumSq += lpY * lpY;

        // Waveform tracking
        if (wfCount === 0) {
          wfMin = sample;
          wfMax = sample;
        } else {
          if (sample < wfMin) wfMin = sample;
          if (sample > wfMax) wfMax = sample;
        }
        wfCount++;
        if (wfCount >= samplesPerWfBucket) {
          rawWaveformMin.push(Number(wfMin.toFixed(3)));
          rawWaveformMax.push(Number(wfMax.toFixed(3)));
          wfCount = 0;
        }

        sampleInBin++;
        if (sampleInBin % SUB_SIZE === 0 && subIdx < SUB_COUNT) {
          subEnergies[subIdx] = Math.sqrt(subSumSq / SUB_SIZE);
          subSumSq = 0;
          subIdx++;
        }

        if (sampleInBin >= SAMPLES_PER_BIN) {
          flushBin();
        }
      }
    }
  });

  if (sampleInBin > 0) flushBin();
  if (wfCount > 0) {
    rawWaveformMin.push(Number(wfMin.toFixed(3)));
    rawWaveformMax.push(Number(wfMax.toFixed(3)));
  }

  // Adaptive loudness baseline & sudden audio variation (positive delta vs 6s local median)
  const allDb = bins.map((b) => b.dbfs);
  const nonSilentDb = allDb.filter((db) => db > -75);
  const noiseFloorDb = nonSilentDb.length
    ? Math.min(-24, computeMedian(nonSilentDb) - 10)
    : -60;

  const WINDOW = 12; // 6 seconds at 0.5s bins
  for (let i = 0; i < bins.length; i++) {
    const startW = Math.max(0, i - Math.floor(WINDOW / 2));
    const endW = Math.min(bins.length, i + Math.ceil(WINDOW / 2));
    const localMedianDb = computeMedian(allDb.slice(startW, endW));

    // Intensity combines absolute loudness above noise floor + peak punch
    const loudNorm = Math.max(0, Math.min(1, (bins[i].dbfs - noiseFloorDb) / 36));
    const intensity = Math.min(1, loudNorm * 0.78 + bins[i].peak * 0.22);

    // Variation captures sudden loudness jumps / excited reactions above local context
    const deltaDb = Math.max(0, bins[i].dbfs - localMedianDb);
    const prevDeltaDb = i > 0 ? Math.max(0, bins[i].dbfs - bins[i - 1].dbfs) : 0;
    const variation = Math.min(1, (deltaDb / 14) * 0.65 + (prevDeltaDb / 12) * 0.35);

    bins[i].audioIntensity = Number(intensity.toFixed(4));
    bins[i].audioVariation = Number(variation.toFixed(4));
  }

  const waveformPeaks = rawWaveformMin.map((min, idx) => [min, rawWaveformMax[idx]]);
  if (waveformOutPath) {
    await fs.writeFile(
      waveformOutPath,
      JSON.stringify({
        duration,
        bucketCount: waveformPeaks.length,
        peaks: waveformPeaks
      })
    );
  }

  return {
    hasAudio: true,
    binSeconds: BIN_SECONDS,
    bins,
    waveformPeaks,
    noiseFloorDb: Number(noiseFloorDb.toFixed(2))
  };
}
