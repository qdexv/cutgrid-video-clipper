import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { TEMP_DIR, UPLOADS_DIR } from '../config/index.js';
import { getAllSettings, getDb, mapClipRow, mapProjectRow } from '../database/db.js';
import { analyzeAudioTrack } from '../detectors/audioDetector.js';
import { scoreHighlights } from '../detectors/highlightScorer.js';
import { detectMotion } from '../detectors/motionDetector.js';
import { detectScenes, runVisualAnalysis } from '../detectors/sceneDetector.js';
import { detectSilence } from '../detectors/silenceDetector.js';
import { detectSpeech } from '../detectors/speechDetector.js';
import { jobManager } from '../services/jobManager.js';
import { ensureProjectDirs, removeDirSafe } from '../utils/paths.js';
import { generateClips } from '../processors/clipGenerator.js';
import { analyzeBatchClipCrops, analyzeClipCrop } from '../processors/cropProcessor.js';
import { probeVideo } from '../processors/videoProcessor.js';
import { downloadVideoFromUrl, validateExternalVideoUrl } from './linkImporter.js';

export function updateProjectStatus(projectId, patch) {
  const db = getDb();
  const now = new Date().toISOString();
  const fields = [];
  const params = [];

  if (patch.name !== undefined) { fields.push('name = ?'); params.push(patch.name); }
  if (patch.originalFilename !== undefined) { fields.push('original_filename = ?'); params.push(patch.originalFilename); }
  if (patch.sourcePath !== undefined) { fields.push('source_path = ?'); params.push(patch.sourcePath); }
  if (patch.duration !== undefined) { fields.push('duration = ?'); params.push(patch.duration); }
  if (patch.width !== undefined) { fields.push('width = ?'); params.push(patch.width); }
  if (patch.height !== undefined) { fields.push('height = ?'); params.push(patch.height); }
  if (patch.fps !== undefined) { fields.push('fps = ?'); params.push(patch.fps); }
  if (patch.isVfr !== undefined) { fields.push('is_vfr = ?'); params.push(patch.isVfr ? 1 : 0); }
  if (patch.codec !== undefined) { fields.push('codec = ?'); params.push(patch.codec); }
  if (patch.bitrate !== undefined) { fields.push('bitrate = ?'); params.push(patch.bitrate); }
  if (patch.fileSize !== undefined) { fields.push('file_size = ?'); params.push(patch.fileSize); }
  if (patch.hasAudio !== undefined) { fields.push('has_audio = ?'); params.push(patch.hasAudio ? 1 : 0); }
  if (patch.audioTracks !== undefined) { fields.push('audio_tracks_json = ?'); params.push(JSON.stringify(patch.audioTracks)); }
  if (patch.status !== undefined) { fields.push('status = ?'); params.push(patch.status); }
  if (patch.errorMessage !== undefined) { fields.push('error_message = ?'); params.push(patch.errorMessage); }
  if (patch.waveformPath !== undefined) { fields.push('waveform_path = ?'); params.push(patch.waveformPath); }
  if (patch.selectedAudioStream !== undefined) { fields.push('selected_audio_stream = ?'); params.push(patch.selectedAudioStream); }
  if (patch.analysisSummary !== undefined) { fields.push('analysis_summary_json = ?'); params.push(JSON.stringify(patch.analysisSummary)); }

  fields.push('updated_at = ?');
  params.push(now, projectId);

  db.prepare(`UPDATE projects SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  const updated = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  jobManager.emitEvent(projectId, 'project', updated);
  return updated;
}

export function saveGeneratedClips(projectId, clips) {
  const db = getDb();
  const now = new Date().toISOString();

  // Clear previously auto-generated clips when re-running analysis/regeneration
  db.prepare(`DELETE FROM clips WHERE project_id = ?`).run(projectId);

  const insert = db.prepare(`
    INSERT INTO clips (
      id, project_id, title, start_time, end_time, duration, highlight_score,
      score_breakdown_json, detection_reasons_json, transcript_excerpt, thumbnail_path,
      crop_mode, crop_keyframes_json, manual_crop_x, manual_crop_y, crop_margin,
      aspect_ratio, playback_speed, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'generated', ?, ?)
  `);

  for (const clip of clips) {
    insert.run(
      clip.id,
      projectId,
      clip.title,
      clip.startTime,
      clip.endTime,
      clip.duration,
      clip.highlightScore,
      JSON.stringify(clip.scoreBreakdown),
      JSON.stringify(clip.detectionReasons),
      clip.transcriptExcerpt || null,
      clip.thumbnailPath || null,
      clip.cropMode || 'auto',
      JSON.stringify(clip.cropKeyframes || []),
      clip.manualCropX ?? 0.5,
      clip.manualCropY ?? 0.5,
      clip.cropMargin ?? 0.08,
      clip.aspectRatio || '9:16',
      clip.playbackSpeed ?? 1.0,
      now,
      now
    );
  }

  return db
    .prepare('SELECT * FROM clips WHERE project_id = ? ORDER BY highlight_score DESC')
    .all(projectId)
    .map(mapClipRow);
}

async function executeAnalysisPipeline(project, mergedSettings, { signal, reportProgress, progressOffset = 0, progressSpan = 100 }) {
  const projectId = project.id;
  const { uploadDir, tempDir } = await ensureProjectDirs(projectId);
  const artifactsDir = path.join(uploadDir, 'artifacts');
  await fs.mkdir(artifactsDir, { recursive: true });
  const waveformPath = path.join(artifactsDir, 'waveform.json');

  const scaleReport = (rawPct, stage, details = {}) => {
    const mapped = progressOffset + (Math.max(0, Math.min(100, rawPct)) / 100) * progressSpan;
    reportProgress(mapped, stage, details);
  };

  try {
    // Stage 1: Run Audio DSP -> Silence Detection IN PARALLEL with OpenCV Scene & Motion Analysis (5% -> 80%)
    let audioStageLabel = project.hasAudio ? 'running' : 'skipped (no audio)';
    let silenceStageLabel = project.hasAudio ? 'pending' : 'skipped';
    let sceneStageLabel = 'running';
    let motionStageLabel = 'running';
    let audioPct = project.hasAudio ? 0 : 100;
    let visualPct = 0;

    const emitConcurrentProgress = () => {
      const combined = 5 + ((audioPct * 0.25 + visualPct * 0.75) / 100) * 75;
      scaleReport(combined, 'Analyzing audio signals & OpenCV motion/scene transitions', {
        audioStatus: audioStageLabel,
        silenceStatus: silenceStageLabel,
        sceneStatus: sceneStageLabel,
        motionStatus: motionStageLabel
      });
    };

    emitConcurrentProgress();

    const audioAndSilencePromise = (async () => {
      const audioRes = await analyzeAudioTrack(project.sourcePath, {
        hasAudio: project.hasAudio,
        audioStreamIndex: project.selectedAudioStream,
        duration: project.duration,
        waveformOutPath: waveformPath,
        signal,
        onProgress: (pct) => {
          audioPct = pct * 0.75;
          audioStageLabel = `${Math.round(pct)}%`;
          emitConcurrentProgress();
        }
      });

      updateProjectStatus(projectId, { waveformPath });
      audioPct = 75;
      audioStageLabel = project.hasAudio ? 'done' : 'no audio';
      silenceStageLabel = project.hasAudio ? 'running' : 'skipped';
      emitConcurrentProgress();

      const silenceRes = await detectSilence(project.sourcePath, {
        hasAudio: project.hasAudio,
        audioStreamIndex: project.selectedAudioStream,
        duration: project.duration,
        noiseThresholdDb: mergedSettings.silenceThresholdDb,
        minSilenceDuration: mergedSettings.minSilenceSeconds,
        audioBins: audioRes.bins,
        signal
      });

      audioPct = 100;
      silenceStageLabel = project.hasAudio ? `done (${silenceRes.silenceIntervals.length} pauses)` : 'skipped';
      emitConcurrentProgress();
      return { audioResult: audioRes, silenceResult: silenceRes };
    })();

    const visualPromise = runVisualAnalysis(project.sourcePath, {
      sampleFps: mergedSettings.frameSampleRateFps,
      duration: project.duration,
      width: project.width,
      height: project.height,
      threads: mergedSettings.processingThreads,
      signal,
      onProgress: (pct, processedSec, sampledFrames) => {
        visualPct = pct;
        sceneStageLabel = `${Math.round(pct)}%`;
        motionStageLabel = `${sampledFrames} frames (${processedSec}s)`;
        emitConcurrentProgress();
      }
    });

    const [{ audioResult, silenceResult }, visualRaw] = await Promise.all([audioAndSilencePromise, visualPromise]);

    const sceneResult = await detectScenes(project.sourcePath, { precomputedVisual: visualRaw });
    const motionResult = await detectMotion(project.sourcePath, { precomputedVisual: visualRaw });
    sceneStageLabel = `done (${sceneResult.sceneCuts.length} cuts)`;
    motionStageLabel = `done (${motionResult.sampledFrames} frames)`;

    // Stage 2: Optional Local Speech Recognition / Acoustic VAD (80% -> 84%)
    scaleReport(81, 'Evaluating speech activity boundaries', {
      audioStatus: audioStageLabel,
      silenceStatus: silenceStageLabel,
      sceneStatus: sceneStageLabel,
      motionStatus: motionStageLabel,
      speechStatus: 'running'
    });

    const speechResult = await detectSpeech(project.sourcePath, {
      hasAudio: project.hasAudio,
      audioStreamIndex: project.selectedAudioStream,
      audioBins: audioResult.bins,
      tempDir,
      settings: mergedSettings,
      signal
    });

    // Stage 3: Highlight Scoring & Clip Boundary Generation + Parallel Thumbnails (84% -> 91%)
    scaleReport(85, 'Scoring highlight candidates and snapping clip boundaries', {
      audioStatus: audioStageLabel,
      silenceStatus: silenceStageLabel,
      sceneStatus: sceneStageLabel,
      motionStatus: motionStageLabel,
      speechStatus: speechResult.mode
    });

    const scoring = scoreHighlights({
      duration: project.duration,
      hasAudio: project.hasAudio,
      audioBins: audioResult.bins,
      motionBins: motionResult.motionBins,
      sceneBins: sceneResult.sceneBins,
      speechBins: speechResult.speechBins,
      silenceIntervals: silenceResult.silenceIntervals,
      sceneCuts: sceneResult.sceneCuts,
      settings: mergedSettings
    });

    const generated = await generateClips({
      project,
      candidates: scoring.candidates,
      silenceIntervals: silenceResult.silenceIntervals,
      speechSegments: speechResult.segments,
      sceneCuts: sceneResult.sceneCuts,
      artifactsDir,
      settings: mergedSettings,
      signal
    });

    // Stage 4: Batch OpenCV Subject Tracking across all clips in 1 process (91% -> 99%)
    if (generated.length > 0) {
      scaleReport(92, `Tracking subject framing for ${generated.length} clips`, {
        audioStatus: audioStageLabel,
        silenceStatus: silenceStageLabel,
        sceneStatus: sceneStageLabel,
        motionStatus: motionStageLabel,
        cropStatus: `0/${generated.length}`
      });

      const cropMap = await analyzeBatchClipCrops(project.sourcePath, generated, {
        sceneCuts: sceneResult.sceneCuts,
        width: project.width,
        height: project.height,
        signal,
        onProgress: (completed, total, pct) => {
          scaleReport(92 + (pct / 100) * 7, `Tracking subject framing (${completed}/${total})`, {
            audioStatus: audioStageLabel,
            silenceStatus: silenceStageLabel,
            sceneStatus: sceneStageLabel,
            motionStatus: motionStageLabel,
            cropStatus: `${completed}/${total}`
          });
        }
      });

      for (const clip of generated) {
        clip.cropKeyframes = cropMap[clip.id] || [{ t: 0, xNorm: 0.5, yNorm: 0.5, source: 'center' }];
      }
    }

    const savedClips = saveGeneratedClips(projectId, generated);

    const activeDbs = audioResult.bins.map((b) => b.dbfs).filter((v) => v > -90);
    const peakDb = activeDbs.length ? Number(Math.max(...activeDbs).toFixed(1)) : -96;
    const meanMotion = motionResult.motionBins.length
      ? Number((motionResult.motionBins.reduce((s, b) => s + b.motionIntensity, 0) / motionResult.motionBins.length).toFixed(3))
      : 0;
    const silenceDurationTotal = Number(
      silenceResult.silenceIntervals.reduce((s, iv) => s + iv.duration, 0).toFixed(1)
    );

    const analysisSummary = {
      methodology: scoring.methodology,
      weightsUsed: scoring.weightsUsed,
      binSeconds: scoring.binSeconds,
      speechMode: speechResult.mode,
      noiseFloorDb: audioResult.noiseFloorDb,
      peakDb,
      meanMotion,
      silenceDurationTotal,
      silenceCount: silenceResult.silenceIntervals.length,
      deadZones: silenceResult.deadZones,
      silenceIntervals: silenceResult.silenceIntervals,
      sceneCuts: sceneResult.sceneCuts,
      sampledFrames: motionResult.sampledFrames,
      timeline: scoring.timeline,
      analyzedAt: new Date().toISOString()
    };

    updateProjectStatus(projectId, {
      status: 'ready',
      errorMessage: null,
      analysisSummary
    });

    jobManager.emitEvent(projectId, 'clips', savedClips);

    if (mergedSettings.autoCleanupTemp) {
      await removeDirSafe(path.join(TEMP_DIR, projectId)).catch(() => {});
    }

    return { clipCount: savedClips.length };
  } catch (err) {
    if (err?.name === 'AbortError' || signal.aborted) {
      updateProjectStatus(projectId, { status: 'cancelled', errorMessage: 'Analysis cancelled by user' });
    } else {
      updateProjectStatus(projectId, { status: 'error', errorMessage: err.message });
    }
    if (mergedSettings.autoCleanupTemp) {
      await removeDirSafe(path.join(TEMP_DIR, projectId)).catch(() => {});
    }
    throw err;
  }
}

export function startProjectAnalysisJob(projectId, overrideOptions = {}) {
  const db = getDb();
  const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  if (!project) {
    const err = new Error('Project not found');
    err.statusCode = 404;
    throw err;
  }

  const baseSettings = getAllSettings();
  const mergedSettings = {
    ...baseSettings,
    ...overrideOptions,
    weights: {
      ...baseSettings.weights,
      ...(overrideOptions.weights || {})
    }
  };

  if (overrideOptions.selectedAudioStream !== undefined) {
    updateProjectStatus(projectId, { selectedAudioStream: Number(overrideOptions.selectedAudioStream) });
    project.selectedAudioStream = Number(overrideOptions.selectedAudioStream);
  }

  updateProjectStatus(projectId, { status: 'analyzing', errorMessage: null });

  return jobManager.enqueue(projectId, 'analyze', 'Preparing analysis pipeline', (ctx) =>
    executeAnalysisPipeline(project, mergedSettings, ctx)
  );
}

export async function startUrlImportJob({ url, name, autoAnalyze = true, analysisOptions = {} }) {
  const parsedUrl = await validateExternalVideoUrl(url);
  const db = getDb();
  const projectId = crypto.randomUUID();
  const now = new Date().toISOString();
  const fallbackName = (name && String(name).trim()) || parsedUrl.hostname || 'Linked Video';

  const { uploadDir } = await ensureProjectDirs(projectId);
  const placeholderPath = path.join(uploadDir, 'pending');

  db.prepare(`
    INSERT INTO projects (
      id, name, original_filename, source_path, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, 'downloading', ?, ?)
  `).run(
    projectId,
    fallbackName.slice(0, 80),
    parsedUrl.hostname,
    placeholderPath,
    now,
    now
  );

  const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  const baseSettings = getAllSettings();
  const mergedSettings = {
    ...baseSettings,
    ...analysisOptions,
    weights: {
      ...baseSettings.weights,
      ...(analysisOptions.weights || {})
    }
  };

  const job = jobManager.enqueue(
    projectId,
    autoAnalyze ? 'analyze' : 'import_url',
    'Downloading video from link',
    async ({ signal, reportProgress }) => {
      const downloadWeight = autoAnalyze ? 25 : 95;
      try {
        reportProgress(2, 'Connecting to remote video link', {
          downloadStatus: 'running',
          audioStatus: 'pending',
          silenceStatus: 'pending',
          sceneStatus: 'pending',
          motionStatus: 'pending'
        });

        const downloaded = await downloadVideoFromUrl(parsedUrl.toString(), uploadDir, {
          signal,
          settings: mergedSettings,
          onProgress: (pct) => {
            reportProgress(2 + (pct / 100) * (downloadWeight - 2), 'Downloading video from link', {
              downloadStatus: `${Math.round(pct)}%`
            });
          }
        });

        reportProgress(downloadWeight, 'Inspecting downloaded video streams with FFprobe', {
          downloadStatus: 'done'
        });

        const meta = await probeVideo(downloaded.filePath, signal);
        const finalName = (name && String(name).trim()) || downloaded.title || fallbackName;

        const updatedProject = updateProjectStatus(projectId, {
          name: finalName.slice(0, 100),
          originalFilename: downloaded.filename,
          sourcePath: downloaded.filePath,
          duration: meta.duration,
          width: meta.width,
          height: meta.height,
          fps: meta.fps,
          isVfr: meta.isVfr,
          codec: meta.codec,
          bitrate: meta.bitrate,
          fileSize: meta.fileSize,
          hasAudio: meta.hasAudio,
          audioTracks: meta.audioTracks,
          status: autoAnalyze ? 'analyzing' : 'imported',
          errorMessage: null
        });

        if (!autoAnalyze) {
          return { imported: true };
        }

        return await executeAnalysisPipeline(updatedProject, mergedSettings, {
          signal,
          reportProgress,
          progressOffset: 25,
          progressSpan: 75
        });
      } catch (err) {
        if (err?.name === 'AbortError' || signal.aborted) {
          updateProjectStatus(projectId, { status: 'cancelled', errorMessage: 'Link import cancelled by user' });
        } else {
          updateProjectStatus(projectId, { status: 'error', errorMessage: err.message });
        }
        await removeDirSafe(uploadDir).catch(() => {});
        throw err;
      }
    }
  );

  return { project, job };
}

export function regenerateClipsFromExistingAnalysis(projectId, overrideOptions = {}) {
  const db = getDb();
  const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  if (!project) {
    const err = new Error('Project not found');
    err.statusCode = 404;
    throw err;
  }
  if (!project.analysisSummary?.timeline?.length) {
    return startProjectAnalysisJob(projectId, overrideOptions);
  }

  const baseSettings = getAllSettings();
  const mergedSettings = {
    ...baseSettings,
    ...overrideOptions,
    weights: {
      ...baseSettings.weights,
      ...(overrideOptions.weights || {})
    }
  };

  return jobManager.enqueue(projectId, 'generate_clips', 'Re-scoring highlights from cached signals', async ({ signal, reportProgress }) => {
    const artifactsDir = path.join(UPLOADS_DIR, projectId, 'artifacts');
    await fs.mkdir(artifactsDir, { recursive: true });

    const timeline = project.analysisSummary.timeline;
    const audioBins = timeline.map((b) => ({
      t: b.t,
      audioIntensity: b.audioIntensity,
      audioVariation: b.audioVariation,
      speechActivity: b.speechActivity,
      dbfs: b.dbfs
    }));
    const motionBins = timeline.map((b) => ({ t: b.t, motionIntensity: b.motionIntensity }));
    const sceneBins = timeline.map((b) => ({ t: b.t, sceneChange: b.sceneChange }));
    const speechBins = timeline.map((b) => ({ t: b.t, speechActivity: b.speechActivity }));

    reportProgress(25, 'Recalculating highlight scores with updated settings');
    const scoring = scoreHighlights({
      duration: project.duration,
      hasAudio: project.hasAudio,
      audioBins,
      motionBins,
      sceneBins,
      speechBins,
      silenceIntervals: project.analysisSummary.silenceIntervals || [],
      sceneCuts: project.analysisSummary.sceneCuts || [],
      settings: mergedSettings,
      skipNormalization: true
    });

    reportProgress(55, 'Generating non-overlapping clip boundaries & thumbnails');
    const generated = await generateClips({
      project,
      candidates: scoring.candidates,
      silenceIntervals: project.analysisSummary.silenceIntervals || [],
      speechSegments: [],
      sceneCuts: project.analysisSummary.sceneCuts || [],
      artifactsDir,
      settings: mergedSettings,
      signal
    });

    if (generated.length > 0) {
      const cropMap = await analyzeBatchClipCrops(project.sourcePath, generated, {
        sceneCuts: project.analysisSummary.sceneCuts || [],
        width: project.width,
        height: project.height,
        signal,
        onProgress: (completed, total, pct) => {
          reportProgress(65 + (pct / 100) * 30, `Tracking crop subject (${completed}/${total})`);
        }
      });
      for (const clip of generated) {
        clip.cropKeyframes = cropMap[clip.id] || [{ t: 0, xNorm: 0.5, yNorm: 0.5, source: 'center' }];
      }
    }

    const savedClips = saveGeneratedClips(projectId, generated);
    updateProjectStatus(projectId, {
      status: 'ready',
      analysisSummary: {
        ...project.analysisSummary,
        weightsUsed: scoring.weightsUsed,
        timeline: scoring.timeline
      }
    });
    jobManager.emitEvent(projectId, 'clips', savedClips);
    return { clipCount: savedClips.length };
  });
}

export function createManualClip(projectId, { startTime, endTime, title }) {
  const db = getDb();
  const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  if (!project) {
    const err = new Error('Project not found');
    err.statusCode = 404;
    throw err;
  }

  const start = Math.max(0, Math.min(project.duration - 0.5, Number(startTime)));
  const end = Math.max(start + 0.5, Math.min(project.duration, Number(endTime)));
  const duration = Number((end - start).toFixed(2));
  const id = crypto.randomUUID();
  const now = new Date().toISOString();
  const settings = getAllSettings();

  db.prepare(`
    INSERT INTO clips (
      id, project_id, title, start_time, end_time, duration, highlight_score,
      score_breakdown_json, detection_reasons_json, crop_mode, crop_keyframes_json,
      manual_crop_x, manual_crop_y, crop_margin, aspect_ratio, playback_speed, status, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'auto', '[]', 0.5, 0.5, 0.08, ?, 1.0, 'edited', ?, ?)
  `).run(
    id,
    projectId,
    title || `Manual Clip (${start.toFixed(1)}s - ${end.toFixed(1)}s)`,
    start,
    end,
    duration,
    50,
    JSON.stringify({ audioIntensity: 0, motionIntensity: 0, sceneChanges: 0, speechActivity: 0, audioVariation: 0 }),
    JSON.stringify(['Created manually by user in timeline editor']),
    settings.defaultExportAspectRatio || '9:16',
    now,
    now
  );

  return mapClipRow(db.prepare('SELECT * FROM clips WHERE id = ?').get(id));
}
