import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { FFMPEG_PATH, FFMPEG_TIMEOUT_MS, PYTHON_PATH } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const CV_ANALYZER_SCRIPT = path.resolve(__dirname, '../workers/cv_analyzer.py');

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

  if (!finalResult) {
    throw new Error('OpenCV analyzer exited without producing visual analysis output.');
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
