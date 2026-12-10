import crypto from 'node:crypto';
import fsp from 'node:fs/promises';
import path from 'node:path';
import { getAllSettings, getDb, mapClipRow, mapExportRow, mapProjectRow } from '../database/db.js';
import { exportClipToDisk } from '../processors/exportProcessor.js';
import { jobManager } from '../services/jobManager.js';
import { assertValidId } from '../utils/paths.js';

function createExportRow({ id, projectId, clipId, options, settings }) {
  const db = getDb();
  const now = new Date().toISOString();
  db.prepare(`
    INSERT INTO exports (
      id, project_id, clip_id, filename, output_path, aspect_ratio,
      resolution, format, bitrate, fps, status, created_at
    ) VALUES (?, ?, ?, ?, '', ?, ?, ?, ?, ?, 'queued', ?)
  `).run(
    id,
    projectId,
    clipId,
    'pending',
    options.aspectRatio || settings.defaultExportAspectRatio || '9:16',
    options.resolution || settings.defaultExportResolution || '1080p',
    options.format || settings.defaultExportFormat || 'mp4',
    options.bitrate || settings.defaultExportBitrate || '6M',
    String(options.fps || settings.defaultExportFps || 'source'),
    now
  );
}

function updateExportRow(exportId, patch) {
  const db = getDb();
  const fields = [];
  const params = [];
  for (const [col, val] of Object.entries(patch)) {
    fields.push(`${col} = ?`);
    params.push(val);
  }
  params.push(exportId);
  db.prepare(`UPDATE exports SET ${fields.join(', ')} WHERE id = ?`).run(...params);
  return mapExportRow(db.prepare('SELECT * FROM exports WHERE id = ?').get(exportId));
}

export function exportSingleClip(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const clipId = assertValidId(req.params.clipId, 'clipId');
  const db = getDb();

  const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  const clip = mapClipRow(db.prepare(`SELECT * FROM clips WHERE id = ? AND project_id = ? AND status != 'deleted'`).get(clipId, projectId));
  if (!project || !clip) {
    return res.status(404).json({ error: 'Project or clip not found' });
  }

  const settings = getAllSettings();
  const options = req.body || {};
  const exportId = crypto.randomUUID();
  createExportRow({ id: exportId, projectId, clipId, options, settings });

  const job = jobManager.enqueue(projectId, 'export_clip', `Exporting "${clip.title}"`, async ({ signal, reportProgress }) => {
    updateExportRow(exportId, { status: 'exporting' });
    try {
      const result = await exportClipToDisk({
        project,
        clip,
        exportId,
        options,
        settings,
        signal,
        onProgress: (pct) => reportProgress(pct, `Encoding "${clip.title}"`, { exportId })
      });

      const updated = updateExportRow(exportId, {
        status: 'completed',
        filename: result.filename,
        output_path: result.outputPath,
        aspect_ratio: result.aspectRatio,
        resolution: result.resolution,
        format: result.format,
        bitrate: result.bitrate,
        fps: result.fps,
        encoder_used: result.encoderUsed,
        file_size: result.fileSize,
        duration: result.duration
      });

      jobManager.emitEvent(projectId, 'export', updated);
      return { exportId, outputPath: result.outputPath };
    } catch (err) {
      const status = err?.name === 'AbortError' ? 'cancelled' : 'failed';
      const updated = updateExportRow(exportId, { status, error_message: err.message });
      jobManager.emitEvent(projectId, 'export', updated);
      throw err;
    }
  });

  res.status(202).json({ exportId, job });
}

export function exportBatchClips(req, res) {
  const projectId = assertValidId(req.params.projectId, 'projectId');
  const db = getDb();
  const project = mapProjectRow(db.prepare('SELECT * FROM projects WHERE id = ?').get(projectId));
  if (!project) return res.status(404).json({ error: 'Project not found' });

  const options = req.body || {};
  let clips = db
    .prepare(`SELECT * FROM clips WHERE project_id = ? AND status != 'deleted' ORDER BY highlight_score DESC`)
    .all(projectId)
    .map(mapClipRow);

  if (Array.isArray(options.clipIds) && options.clipIds.length > 0) {
    const idSet = new Set(options.clipIds);
    clips = clips.filter((c) => idSet.has(c.id));
  }

  if (clips.length === 0) {
    return res.status(400).json({ error: 'No clips selected for batch export' });
  }

  const settings = getAllSettings();
  const exportPairs = clips.map((clip) => {
    const exportId = crypto.randomUUID();
    createExportRow({ id: exportId, projectId, clipId: clip.id, options, settings });
    return { clip, exportId };
  });

  const job = jobManager.enqueue(projectId, 'export_batch', `Batch exporting ${clips.length} clips`, async ({ signal, reportProgress }) => {
    const completed = [];
    for (let i = 0; i < exportPairs.length; i++) {
      if (signal.aborted) throw new DOMException('Aborted', 'AbortError');
      const { clip, exportId } = exportPairs[i];
      updateExportRow(exportId, { status: 'exporting' });
      try {
        const result = await exportClipToDisk({
          project,
          clip,
          exportId,
          options,
          settings,
          signal,
          onProgress: (pct) => {
            const overall = ((i + pct / 100) / exportPairs.length) * 100;
            reportProgress(overall, `Exporting clip ${i + 1}/${exportPairs.length}: ${clip.title}`, {
              current: i + 1,
              total: exportPairs.length,
              exportId
            });
          }
        });
        const updated = updateExportRow(exportId, {
          status: 'completed',
          filename: result.filename,
          output_path: result.outputPath,
          aspect_ratio: result.aspectRatio,
          resolution: result.resolution,
          format: result.format,
          bitrate: result.bitrate,
          fps: result.fps,
          encoder_used: result.encoderUsed,
          file_size: result.fileSize,
          duration: result.duration
        });
        completed.push(updated);
        jobManager.emitEvent(projectId, 'export', updated);
      } catch (err) {
        const status = err?.name === 'AbortError' ? 'cancelled' : 'failed';
        const updated = updateExportRow(exportId, { status, error_message: err.message });
        jobManager.emitEvent(projectId, 'export', updated);
        if (err?.name === 'AbortError') {
          for (let j = i + 1; j < exportPairs.length; j++) {
            updateExportRow(exportPairs[j].exportId, { status: 'cancelled', error_message: 'Batch cancelled' });
          }
          throw err;
        }
      }
    }
    return { exportedCount: completed.length, total: exportPairs.length };
  });

  res.status(202).json({
    job,
    exportIds: exportPairs.map((p) => p.exportId)
  });
}

export function listExports(req, res) {
  const db = getDb();
  const projectId = req.query.projectId;
  let rows;
  if (projectId) {
    assertValidId(String(projectId), 'projectId');
    rows = db.prepare('SELECT * FROM exports WHERE project_id = ? ORDER BY created_at DESC LIMIT 100').all(projectId);
  } else {
    rows = db.prepare('SELECT * FROM exports ORDER BY created_at DESC LIMIT 100').all();
  }
  res.json({ exports: rows.map(mapExportRow) });
}

export async function downloadExportFile(req, res) {
  const exportId = assertValidId(req.params.exportId, 'exportId');
  const db = getDb();
  const row = db.prepare('SELECT * FROM exports WHERE id = ?').get(exportId);
  if (!row || row.status !== 'completed' || !row.output_path) {
    return res.status(404).json({ error: 'Exported file not found' });
  }

  const resolved = path.resolve(row.output_path);
  try {
    await fsp.access(resolved);
    res.download(resolved, path.basename(resolved), { dotfiles: 'allow' });
  } catch {
    res.status(404).json({ error: 'Exported file no longer exists on disk' });
  }
}
