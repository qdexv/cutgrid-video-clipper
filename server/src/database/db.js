import fs from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { DATA_DIR, DB_PATH, DEFAULT_SETTINGS } from '../config/index.js';

let dbInstance = null;

function safeJsonParse(raw, fallback = null) {
  if (!raw) return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

export function getDb() {
  if (dbInstance) return dbInstance;

  fs.mkdirSync(DATA_DIR, { recursive: true });
  const db = new DatabaseSync(DB_PATH);
  db.exec(`
    PRAGMA journal_mode = WAL;
    PRAGMA foreign_keys = ON;
    PRAGMA synchronous = NORMAL;

    CREATE TABLE IF NOT EXISTS projects (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      original_filename TEXT NOT NULL,
      source_path TEXT NOT NULL,
      waveform_path TEXT,
      duration REAL DEFAULT 0,
      width INTEGER DEFAULT 0,
      height INTEGER DEFAULT 0,
      fps REAL DEFAULT 0,
      is_vfr INTEGER DEFAULT 0,
      codec TEXT,
      bitrate INTEGER DEFAULT 0,
      file_size INTEGER DEFAULT 0,
      has_audio INTEGER DEFAULT 1,
      audio_tracks_json TEXT DEFAULT '[]',
      selected_audio_stream INTEGER DEFAULT 0,
      status TEXT NOT NULL DEFAULT 'imported',
      error_message TEXT,
      analysis_summary_json TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS jobs (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      type TEXT NOT NULL,
      status TEXT NOT NULL,
      stage TEXT,
      progress REAL DEFAULT 0,
      eta_seconds REAL,
      stage_details_json TEXT,
      error_message TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS clips (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      title TEXT NOT NULL,
      start_time REAL NOT NULL,
      end_time REAL NOT NULL,
      duration REAL NOT NULL,
      highlight_score REAL NOT NULL,
      score_breakdown_json TEXT NOT NULL,
      detection_reasons_json TEXT NOT NULL,
      transcript_excerpt TEXT,
      thumbnail_path TEXT,
      crop_mode TEXT NOT NULL DEFAULT 'auto',
      crop_keyframes_json TEXT DEFAULT '[]',
      manual_crop_x REAL NOT NULL DEFAULT 0.5,
      manual_crop_y REAL NOT NULL DEFAULT 0.5,
      crop_margin REAL NOT NULL DEFAULT 0.08,
      aspect_ratio TEXT NOT NULL DEFAULT '9:16',
      playback_speed REAL NOT NULL DEFAULT 1.0,
      status TEXT NOT NULL DEFAULT 'generated',
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS exports (
      id TEXT PRIMARY KEY,
      project_id TEXT NOT NULL,
      clip_id TEXT,
      filename TEXT NOT NULL,
      output_path TEXT NOT NULL,
      aspect_ratio TEXT NOT NULL,
      resolution TEXT NOT NULL,
      format TEXT NOT NULL,
      bitrate TEXT NOT NULL,
      fps TEXT NOT NULL,
      encoder_used TEXT,
      file_size INTEGER DEFAULT 0,
      duration REAL DEFAULT 0,
      status TEXT NOT NULL,
      error_message TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY (project_id) REFERENCES projects(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_jobs_project ON jobs(project_id, created_at DESC);
    CREATE INDEX IF NOT EXISTS idx_clips_project ON clips(project_id, highlight_score DESC);
    CREATE INDEX IF NOT EXISTS idx_exports_project ON exports(project_id, created_at DESC);
  `);

  const insertSetting = db.prepare('INSERT OR IGNORE INTO settings (key, value_json) VALUES (?, ?)');
  for (const [key, val] of Object.entries(DEFAULT_SETTINGS)) {
    insertSetting.run(key, JSON.stringify(val));
  }

  // Mark any jobs left running from an unexpected crash as failed on startup
  const now = new Date().toISOString();
  db.prepare(`UPDATE jobs SET status = 'failed', error_message = 'Server restarted during processing', updated_at = ? WHERE status IN ('queued', 'running')`).run(now);
  db.prepare(`UPDATE projects SET status = 'error', error_message = 'Analysis interrupted by server restart', updated_at = ? WHERE status = 'analyzing'`).run(now);

  dbInstance = db;
  return db;
}

export function getAllSettings() {
  const db = getDb();
  const rows = db.prepare('SELECT key, value_json FROM settings').all();
  const merged = { ...DEFAULT_SETTINGS };
  for (const row of rows) {
    merged[row.key] = safeJsonParse(row.value_json, merged[row.key]);
  }
  return merged;
}

export function updateSettings(patch) {
  const db = getDb();
  const upsert = db.prepare(`
    INSERT INTO settings (key, value_json) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value_json = excluded.value_json
  `);
  const allowedKeys = new Set(Object.keys(DEFAULT_SETTINGS));
  for (const [key, val] of Object.entries(patch || {})) {
    if (allowedKeys.has(key) && val !== undefined) {
      upsert.run(key, JSON.stringify(val));
    }
  }
  return getAllSettings();
}

export function mapProjectRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    name: row.name,
    originalFilename: row.original_filename,
    sourcePath: row.source_path,
    waveformPath: row.waveform_path,
    duration: row.duration,
    width: row.width,
    height: row.height,
    fps: row.fps,
    isVfr: Boolean(row.is_vfr),
    codec: row.codec,
    bitrate: row.bitrate,
    fileSize: row.file_size,
    hasAudio: Boolean(row.has_audio),
    audioTracks: safeJsonParse(row.audio_tracks_json, []),
    selectedAudioStream: row.selected_audio_stream,
    status: row.status,
    errorMessage: row.error_message,
    analysisSummary: safeJsonParse(row.analysis_summary_json, null),
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapClipRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    title: row.title,
    startTime: row.start_time,
    endTime: row.end_time,
    duration: row.duration,
    highlightScore: row.highlight_score,
    scoreBreakdown: safeJsonParse(row.score_breakdown_json, {}),
    detectionReasons: safeJsonParse(row.detection_reasons_json, []),
    transcriptExcerpt: row.transcript_excerpt,
    thumbnailUrl: row.thumbnail_path ? `/api/projects/${row.project_id}/clips/${row.id}/thumbnail` : null,
    cropMode: row.crop_mode,
    cropKeyframes: safeJsonParse(row.crop_keyframes_json, []),
    manualCropX: row.manual_crop_x,
    manualCropY: row.manual_crop_y,
    cropMargin: row.crop_margin,
    aspectRatio: row.aspect_ratio,
    playbackSpeed: row.playback_speed,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapJobRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    type: row.type,
    status: row.status,
    stage: row.stage,
    progress: row.progress,
    etaSeconds: row.eta_seconds,
    stageDetails: safeJsonParse(row.stage_details_json, {}),
    errorMessage: row.error_message,
    createdAt: row.created_at,
    updatedAt: row.updated_at
  };
}

export function mapExportRow(row) {
  if (!row) return null;
  return {
    id: row.id,
    projectId: row.project_id,
    clipId: row.clip_id,
    filename: row.filename,
    outputPath: row.output_path,
    aspectRatio: row.aspect_ratio,
    resolution: row.resolution,
    format: row.format,
    bitrate: row.bitrate,
    fps: row.fps,
    encoderUsed: row.encoder_used,
    fileSize: row.file_size,
    duration: row.duration,
    status: row.status,
    errorMessage: row.error_message,
    downloadUrl: row.status === 'completed' ? `/api/exports/${row.id}/download` : null,
    createdAt: row.created_at
  };
}
