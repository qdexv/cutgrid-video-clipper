import fsp from 'node:fs/promises';
import path from 'node:path';
import { ASPECT_RATIOS, UPLOADS_DIR } from '../config/index.js';
import { getDb, mapClipRow, mapProjectRow } from '../database/db.js';
import { analyzeClipCrop } from '../processors/cropProcessor.js';
import { extractThumbnail } from '../processors/videoProcessor.js';
import { createManualClip } from '../services/pipelineService.js';
import { assertValidId, resolveSafeStoragePath } from '../utils/paths.js';

export function listProjectClips(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const db = getDb();
  const clips = db
    .prepare(`SELECT * FROM clips WHERE project_id = ? AND status != 'deleted' ORDER BY highlight_score DESC`)
    .all(projectId)
    .map(mapClipRow);
  res.json({ clips });
}

export function createClip(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const { startTime, endTime, title } = req.body || {};
  const clip = createManualClip(projectId, { startTime, endTime, title });
  res.status(201).json({ clip });
}

export async function updateClip(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const clipId = assertValidId(req.params.clipId, 'clipId');
  const db = getDb();

  const projectRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  const clipRow = db.prepare('SELECT * FROM clips WHERE id = ? AND project_id = ?').get(clipId, projectId);
  if (!projectRow || !clipRow) {
    return res.status(404).json({ error: 'Clip or project not found' });
  }

  const project = mapProjectRow(projectRow);
  const current = mapClipRow(clipRow);
  const body = req.body || {};

  const startTime = body.startTime !== undefined
    ? Math.max(0, Math.min(project.duration - 0.5, Number(body.startTime)))
    : current.startTime;
  const endTime = body.endTime !== undefined
    ? Math.max(startTime + 0.5, Math.min(project.duration, Number(body.endTime)))
    : Math.max(startTime + 0.5, current.endTime);

  const duration = Number((endTime - startTime).toFixed(2));
  const title = body.title !== undefined ? String(body.title).trim().slice(0, 120) || current.title : current.title;
  const cropMode = ['auto', 'center', 'manual'].includes(body.cropMode) ? body.cropMode : current.cropMode;
  const manualCropX = body.manualCropX !== undefined
    ? Math.max(0, Math.min(1, Number(body.manualCropX)))
    : current.manualCropX;
  const manualCropY = body.manualCropY !== undefined
    ? Math.max(0, Math.min(1, Number(body.manualCropY)))
    : current.manualCropY;
  const cropMargin = body.cropMargin !== undefined
    ? Math.max(0, Math.min(0.25, Number(body.cropMargin)))
    : current.cropMargin;
  const aspectRatio = body.aspectRatio && ASPECT_RATIOS[body.aspectRatio]
    ? body.aspectRatio
    : current.aspectRatio;
  const playbackSpeed = body.playbackSpeed !== undefined
    ? Math.max(0.5, Math.min(2.0, Number(body.playbackSpeed)))
    : current.playbackSpeed;

  let thumbPath = clipRow.thumbnail_path;
  if (body.startTime !== undefined && Math.abs(startTime - current.startTime) > 1.0) {
    const artifactsDir = path.join(UPLOADS_DIR, projectId, 'artifacts');
    await fsp.mkdir(artifactsDir, { recursive: true });
    thumbPath = path.join(artifactsDir, `thumb_${clipId}.jpg`);
    await extractThumbnail(project.sourcePath, startTime + duration * 0.4, thumbPath).catch(() => {});
  }

  const now = new Date().toISOString();
  db.prepare(`
    UPDATE clips
    SET title = ?, start_time = ?, end_time = ?, duration = ?, crop_mode = ?,
        manual_crop_x = ?, manual_crop_y = ?, crop_margin = ?, aspect_ratio = ?,
        playback_speed = ?, thumbnail_path = ?, status = 'edited', updated_at = ?
    WHERE id = ? AND project_id = ?
  `).run(
    title,
    Number(startTime.toFixed(2)),
    Number(endTime.toFixed(2)),
    duration,
    cropMode,
    manualCropX,
    manualCropY,
    cropMargin,
    aspectRatio,
    playbackSpeed,
    thumbPath,
    now,
    clipId,
    projectId
  );

  const updated = mapClipRow(db.prepare('SELECT * FROM clips WHERE id = ?').get(clipId));
  res.json({ clip: updated });
}

export async function retrackClipCrop(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const clipId = assertValidId(req.params.clipId, 'clipId');
  const db = getDb();

  const projectRow = db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId);
  const clipRow = db.prepare('SELECT * FROM clips WHERE id = ? AND project_id = ?').get(clipId, projectId);
  if (!projectRow || !clipRow) {
    return res.status(404).json({ error: 'Clip or project not found' });
  }

  const project = mapProjectRow(projectRow);
  const clip = mapClipRow(clipRow);

  const keyframes = await analyzeClipCrop(project.sourcePath, clip.startTime, clip.endTime, {
    sceneCuts: project.analysisSummary?.sceneCuts || [],
    margin: clip.cropMargin,
    width: project.width,
    height: project.height
  });

  const now = new Date().toISOString();
  db.prepare(`UPDATE clips SET crop_mode = 'auto', crop_keyframes_json = ?, updated_at = ? WHERE id = ?`).run(
    JSON.stringify(keyframes),
    now,
    clipId
  );

  const updated = mapClipRow(db.prepare('SELECT * FROM clips WHERE id = ?').get(clipId));
  res.json({ clip: updated });
}

export function deleteClip(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const clipId = assertValidId(req.params.clipId, 'clipId');
  const db = getDb();
  const result = db.prepare(`UPDATE clips SET status = 'deleted', updated_at = ? WHERE id = ? AND project_id = ?`).run(
    new Date().toISOString(),
    clipId,
    projectId
  );
  if (result.changes === 0) {
    return res.status(404).json({ error: 'Clip not found' });
  }
  res.json({ deleted: true, clipId });
}

export async function serveClipThumbnail(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const clipId = assertValidId(req.params.clipId, 'clipId');
  const db = getDb();
  const row = db.prepare('SELECT thumbnail_path FROM clips WHERE id = ? AND project_id = ?').get(clipId, projectId);
  if (!row || !row.thumbnail_path) {
    return res.status(404).end();
  }
  const safePath = resolveSafeStoragePath(row.thumbnail_path);
  try {
    await fsp.access(safePath);
    res.sendFile(safePath, { dotfiles: 'allow' });
  } catch {
    res.status(404).end();
  }
}
