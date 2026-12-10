import fs from 'node:fs/promises';
import path from 'node:path';
import { FFMPEG_PATH, FFMPEG_TIMEOUT_MS, MODELS_DIR } from '../config/index.js';
import { spawnStreamingProcess } from '../utils/exec.js';

let cachedWhisperFilterSupport = null;

export async function checkWhisperFilterSupport() {
  if (cachedWhisperFilterSupport !== null) return cachedWhisperFilterSupport;
  try {
    const { stdout } = await spawnStreamingProcess(FFMPEG_PATH, ['-hide_banner', '-filters'], { timeoutMs: 5000 });
    cachedWhisperFilterSupport = /\bwhisper\b/.test(stdout);
  } catch {
    cachedWhisperFilterSupport = false;
  }
  return cachedWhisperFilterSupport;
}

export async function getSpeechEngineStatus(settings = {}) {
  const ffmpegWhisper = await checkWhisperFilterSupport();
  const modelFiles = [];
  try {
    const entries = await fs.readdir(MODELS_DIR, { withFileTypes: true });
    for (const ent of entries) {
      if (ent.isFile() && ent.name.endsWith('.bin')) {
        const st = await fs.stat(path.join(MODELS_DIR, ent.name));
        modelFiles.push({
          name: ent.name,
          sizeBytes: st.size
        });
      }
    }
  } catch {
    // ignore missing models dir
  }

  const configuredName = settings.whisperModelName || 'ggml-tiny.en.bin';
  const hasSelectedModel = modelFiles.some((m) => m.name === configuredName);

  return {
    acousticVadAvailable: true,
    localWhisperSupportedByFfmpeg: ffmpegWhisper,
    modelsDir: MODELS_DIR,
    installedModels: modelFiles,
    selectedModel: configuredName,
    selectedModelInstalled: hasSelectedModel,
    readyForLocalTranscription: Boolean(ffmpegWhisper && hasSelectedModel && settings.enableLocalSpeech)
  };
}

export async function detectSpeech(videoPath, options = {}) {
  const {
    hasAudio = true,
    audioStreamIndex = 0,
    audioBins = [],
    tempDir,
    settings = {},
    signal
  } = options;

  if (!hasAudio) {
    return {
      mode: 'none',
      transcriptionAvailable: false,
      segments: [],
      speechBins: audioBins.map((b) => ({ t: b.t, speechActivity: 0 }))
    };
  }

  const baseSpeechBins = audioBins.map((b) => ({
    t: b.t,
    speechActivity: b.speechActivity || 0
  }));

  const status = await getSpeechEngineStatus(settings);
  if (!status.readyForLocalTranscription || !tempDir) {
    return {
      mode: 'acoustic-vad',
      transcriptionAvailable: false,
      modelInstalled: status.selectedModelInstalled,
      segments: [],
      speechBins: baseSpeechBins
    };
  }

  const modelPath = path.join(MODELS_DIR, status.selectedModel);
  const outJsonPath = path.join(tempDir, 'whisper_transcript.json');

  // Escape colons and backslashes for FFmpeg filter option values on Windows
  const escapeFilterPath = (p) => p.replace(/\\/g, '/').replace(/:/g, '\\:');

  const filterExpr = `whisper=model='${escapeFilterPath(modelPath)}':destination='${escapeFilterPath(outJsonPath)}':format=json`;
  const args = [
    '-hide_banner',
    '-loglevel', 'error',
    '-i', videoPath,
    '-vn',
    '-map', `0:a:${Math.max(0, Number(audioStreamIndex) || 0)}`,
    '-af', filterExpr,
    '-f', 'null',
    '-'
  ];

  try {
    await spawnStreamingProcess(FFMPEG_PATH, args, {
      timeoutMs: FFMPEG_TIMEOUT_MS,
      signal
    });

    const raw = await fs.readFile(outJsonPath, 'utf8');
    // FFmpeg whisper filter may write NDJSON lines or a JSON object depending on version
    const segments = [];
    for (const line of raw.split(/\r?\n/)) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      try {
        const obj = JSON.parse(trimmed);
        if (Array.isArray(obj.transcription)) {
          for (const seg of obj.transcription) {
            segments.push({
              start: Number(seg.offsets?.from ?? seg.start ?? 0) / (seg.offsets ? 1000 : 1),
              end: Number(seg.offsets?.to ?? seg.end ?? 0) / (seg.offsets ? 1000 : 1),
              text: String(seg.text || '').trim()
            });
          }
        } else if (typeof obj.text === 'string') {
          segments.push({
            start: Number(obj.start ?? 0),
            end: Number(obj.end ?? 0),
            text: obj.text.trim()
          });
        }
      } catch {
        // skip unparseable line
      }
    }

    // Boost speech bins where local whisper detected clear utterances
    const speechBins = baseSpeechBins.map((b) => {
      const inSeg = segments.some((s) => b.t >= s.start && b.t <= s.end && s.text.length > 0);
      return {
        t: b.t,
        speechActivity: inSeg ? Math.max(b.speechActivity, 0.88) : b.speechActivity
      };
    });

    return {
      mode: 'local-whisper',
      transcriptionAvailable: true,
      modelInstalled: true,
      segments,
      speechBins
    };
  } catch (err) {
    // Graceful fallback to acoustic VAD if optional whisper run fails
    return {
      mode: 'acoustic-vad',
      transcriptionAvailable: false,
      modelInstalled: status.selectedModelInstalled,
      warning: `Local whisper skipped (${err.message}); using acoustic VAD`,
      segments: [],
      speechBins: baseSpeechBins
    };
  }
}
