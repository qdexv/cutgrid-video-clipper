import crypto from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { UPLOADS_DIR } from '../config/index.js';
import { getDb, mapClipRow, mapExportRow, mapProjectRow } from '../database/db.js';
import { probeVideo } from '../processors/videoProcessor.js';
import { jobManager } from '../services/jobManager.js';
import {
  regenerateClipsFromExistingAnalysis,
  startProjectAnalysisJob,
  startUrlImportJob,
  updateProjectStatus
} from '../services/pipelineService.js';
import {
  assertValidId,
  checkAvailableDiskSpace,
  ensureProjectDirs,
  removeDirSafe,
  resolveSafeStoragePath,
  sanitizeFilename,
  validateVideoExtension
} from '../utils/paths.js';

export function listProjects(req, res) {
  const db = getDb();
  const rows = db.prepare(`
    SELECT p.*,
      (SELECT COUNT(*) FROM clips c WHERE c.project_id = p.id AND c.status != 'deleted') AS clip_count,
      (SELECT COUNT(*) FROM exports e WHERE e.project_id = p.id AND e.status = 'completed') AS export_count
    FROM projects p
    ORDER BY p.created_at DESC
  `).all();

  const projects = rows.map((r) => ({
    ...mapProjectRow(r),
    clipCount: r.clip_count,
    exportCount: r.export_count
  }));

  res.json({ projects });
}

export async function importProjectVideo(req, res) {
  if (!req.file) {
    return res.status(400).json({ error: 'No video file received.' });
  }

  const projectId = req.uploadProjectId;
  const uploadedPath = req.file.path;
  const originalName = req.file.originalname || 'video.mp4';

  try {
    validateVideoExtension(originalName);
    const space = await checkAvailableDiskSpace(UPLOADS_DIR, 200 * 1024 * 1024);
    if (!space.sufficient) {
      throw new Error('Insufficient disk space (< 200 MB remaining) to import video.');
    }

    const meta = await probeVideo(uploadedPath);
    const db = getDb();
    const now = new Date().toISOString();
    const projectName = (req.body?.name && String(req.body.name).trim())
      || path.basename(originalName, path.extname(originalName)).slice(0, 80)
      || 'Untitled Project';

    db.prepare(`
      INSERT INTO projects (
        id, name, original_filename, source_path, duration, width, height, fps, is_vfr,
        codec, bitrate, file_size, has_audio, audio_tracks_json, selected_audio_stream,
        status, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, 'imported', ?, ?)
    `).run(
      projectId,
      projectName,
      sanitizeFilename(originalName),
      uploadedPath,
      meta.duration,
      meta.width,
      meta.height,
      meta.fps,
      meta.isVfr ? 1 : 0,
      meta.codec,
      meta.bitrate,
      meta.fileSize,
      meta.hasAudio ? 1 : 0,
      JSON.stringify(meta.audioTracks),
      now,
      now
    );

    const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
    res.status(201).json({ project, metadata: meta });
  } catch (err) {
    await removeDirSafe(path.dirname(uploadedPath)).catch(() => {});
    const status = err.statusCode || 400;
    res.status(status).json({ error: err.message || 'Invalid or corrupted video file.' });
  }
}

export async function importProjectFromUrl(req, res) {
  const { url, name, autoAnalyze = true, ...analysisOptions } = req.body || {};
  if (!url || !String(url).trim()) {
    return res.status(400).json({ error: 'Video URL is required.' });
  }

  try {
    const space = await checkAvailableDiskSpace(UPLOADS_DIR, 200 * 1024 * 1024);
    if (!space.sufficient) {
      return res.status(400).json({ error: 'Insufficient disk space (< 200 MB remaining) to download video.' });
    }

    const result = await startUrlImportJob({
      url: String(url).trim(),
      name,
      autoAnalyze: Boolean(autoAnalyze),
      analysisOptions
    });
    res.status(202).json(result);
  } catch (err) {
    const status = err.statusCode || 400;
    res.status(status).json({ error: err.message || 'Invalid video URL.' });
  }
}

export function getProject(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const db = getDb();
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!row) {
    return res.status(404).json({ error: 'Project not found' });
  }

  const project = mapProjectRow(row);
  const clips = db
    .prepare(`SELECT * FROM clips WHERE project_id = ? AND status != 'deleted' ORDER BY highlight_score DESC`)
    .all(projectId)
    .map(mapClipRow);
  const exportsList = db
    .prepare('SELECT * FROM exports WHERE project_id = ? ORDER BY created_at DESC')
    .all(projectId)
    .map(mapExportRow);
  const activeJob = jobManager.getActiveJobForProject(projectId);
  const recentJobs = jobManager.listProjectJobs(projectId);

  res.json({ project, clips, exports: exportsList, activeJob, recentJobs });
}

export async function deleteProject(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const db = getDb();
  const row = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  if (!row) {
    return res.status(404).json({ error: 'Project not found' });
  }

  jobManager.cancelProjectJobs(projectId);
  db.prepare('DELETE FROM projects WHERE id = ?').run(projectId);

  const { uploadDir, tempDir, exportDir } = await ensureProjectDirs(projectId);
  await Promise.all([
    removeDirSafe(uploadDir).catch(() => {}),
    removeDirSafe(tempDir).catch(() => {}),
    removeDirSafe(exportDir).catch(() => {})
  ]);

  res.json({ deleted: true, projectId });
}

export function startAnalysis(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const existing = jobManager.getActiveJobForProject(projectId);
  if (existing && existing.type === 'analyze') {
    return res.status(409).json({ error: 'An analysis job is already running for this project.', job: existing });
  }

  const job = startProjectAnalysisJob(projectId, req.body || {});
  res.status(202).json({ job });
}

export function regenerateClips(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const job = regenerateClipsFromExistingAnalysis(projectId, req.body || {});
  res.status(202).json({ job });
}

export function cancelAnalysis(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const cancelledCount = jobManager.cancelProjectJobs(projectId);
  if (cancelledCount > 0) {
    updateProjectStatus(projectId, { status: 'cancelled', errorMessage: 'Cancelled by user' });
  }
  res.json({ cancelledCount });
}

export async function getWaveform(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const db = getDb();
  const row = db.prepare('SELECT waveform_path, duration FROM projects WHERE id = ?').get(projectId);
  if (!row) return res.status(404).json({ error: 'Project not found' });
  if (!row.waveform_path) return res.json({ duration: row.duration || 0, peaks: [] });

  try {
    const safePath = resolveSafeStoragePath(row.waveform_path);
    const raw = await fsp.readFile(safePath, 'utf8');
    res.type('application/json').send(raw);
  } catch {
    res.json({ duration: row.duration || 0, peaks: [] });
  }
}

export async function streamSourceVideo(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const db = getDb();
  const row = db.prepare('SELECT source_path, original_filename FROM projects WHERE id = ?').get(projectId);
  if (!row) return res.status(404).json({ error: 'Project not found' });

  const safePath = resolveSafeStoragePath(row.source_path);
  let stat;
  try {
    stat = await fsp.stat(safePath);
  } catch {
    return res.status(404).json({ error: 'Source video file missing from disk' });
  }

  const ext = path.extname(safePath).toLowerCase();
  const mimeMap = {
    '.mp4': 'video/mp4',
    '.m4v': 'video/mp4',
    '.webm': 'video/webm',
    '.mov': 'video/quicktime',
    '.mkv': 'video/x-matroska',
    '.avi': 'video/x-msvideo'
  };
  const contentType = mimeMap[ext] || 'application/octet-stream';
  const fileSize = stat.size;
  const range = req.headers.range;

  if (range) {
    const match = /^bytes=(\d*)-(\d*)$/.exec(range);
    if (!match) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    const start = match[1] ? Number(match[1]) : 0;
    const end = match[2] ? Math.min(fileSize - 1, Number(match[2])) : Math.min(fileSize - 1, start + 4 * 1024 * 1024 - 1);
    if (start >= fileSize || start > end) {
      return res.status(416).set('Content-Range', `bytes */${fileSize}`).end();
    }
    const chunkSize = end - start + 1;
    res.writeHead(206, {
      'Content-Range': `bytes ${start}-${end}/${fileSize}`,
      'Accept-Ranges': 'bytes',
      'Content-Length': chunkSize,
      'Content-Type': contentType
    });
    const stream = fs.createReadStream(safePath, { start, end });
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  } else {
    res.writeHead(200, {
      'Content-Length': fileSize,
      'Accept-Ranges': 'bytes',
      'Content-Type': contentType
    });
    const stream = fs.createReadStream(safePath);
    stream.on('error', () => res.destroy());
    stream.pipe(res);
  }
}

export function createUploadMiddleware(multerInstance) {
  return (req, res, next) => {
    req.uploadProjectId = crypto.randomUUID();
    multerInstance.single('video')(req, res, (err) => {
      if (err) {
        return res.status(400).json({ error: err.message || 'Upload failed' });
      }
      next();
    });
  };
}
