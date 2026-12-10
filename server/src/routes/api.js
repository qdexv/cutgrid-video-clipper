import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import multer from 'multer';
import { MAX_UPLOAD_BYTES, UPLOADS_DIR } from '../config/index.js';
import {
  createClip,
  deleteClip,
  listProjectClips,
  retrackClipCrop,
  serveClipThumbnail,
  updateClip
} from '../controllers/clipController.js';
import {
  downloadExportFile,
  exportBatchClips,
  exportSingleClip,
  listExports
} from '../controllers/exportController.js';
import {
  cancelAnalysis,
  createUploadMiddleware,
  deleteProject,
  getProject,
  getWaveform,
  importProjectFromUrl,
  importProjectVideo,
  listProjects,
  regenerateClips,
  startAnalysis,
  streamSourceVideo
} from '../controllers/projectController.js';
import {
  cleanupTempStorage,
  clearYtdlpCookies,
  downloadLocalWhisperModel,
  getSettings,
  getSystemInfo,
  putSettings,
  subscribeGlobalEvents,
  subscribeProjectEvents,
  uploadYtdlpCookies
} from '../controllers/systemController.js';
import { validateVideoExtension } from '../utils/paths.js';

const storage = multer.diskStorage({
  destination: (req, file, cb) => {
    const dir = path.join(UPLOADS_DIR, req.uploadProjectId);
    fs.mkdirSync(dir, { recursive: true });
    cb(null, dir);
  },
  filename: (req, file, cb) => {
    try {
      const ext = validateVideoExtension(file.originalname);
      cb(null, `source${ext}`);
    } catch (err) {
      cb(err);
    }
  }
});

const upload = multer({
  storage,
  limits: { fileSize: MAX_UPLOAD_BYTES },
  fileFilter: (req, file, cb) => {
    try {
      validateVideoExtension(file.originalname);
      cb(null, true);
    } catch (err) {
      cb(err);
    }
  }
});

const cookieUpload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 2 * 1024 * 1024 }
});

const router = express.Router();

// System & settings
router.get('/system', getSystemInfo);
router.get('/settings', getSettings);
router.put('/settings', putSettings);
router.post('/system/cleanup-temp', cleanupTempStorage);
router.post('/system/speech-model/download', downloadLocalWhisperModel);
router.post('/system/ytdlp-cookies', cookieUpload.single('cookies'), uploadYtdlpCookies);
router.delete('/system/ytdlp-cookies', clearYtdlpCookies);
router.get('/events', subscribeGlobalEvents);

// Projects
router.get('/projects', listProjects);
router.post('/projects/import', createUploadMiddleware(upload), importProjectVideo);
router.post('/projects/import-url', importProjectFromUrl);
router.get('/projects/:projectId', getProject);
router.delete('/projects/:projectId', deleteProject);
router.get('/projects/:projectId/events', subscribeProjectEvents);
router.post('/projects/:projectId/analyze', startAnalysis);
router.post('/projects/:projectId/regenerate', regenerateClips);
router.post('/projects/:projectId/cancel', cancelAnalysis);
router.get('/projects/:projectId/video', streamSourceVideo);
router.get('/projects/:projectId/waveform', getWaveform);

// Clips
router.get('/projects/:projectId/clips', listProjectClips);
router.post('/projects/:projectId/clips', createClip);
router.patch('/projects/:projectId/clips/:clipId', updateClip);
router.post('/projects/:projectId/clips/:clipId/retrack', retrackClipCrop);
router.delete('/projects/:projectId/clips/:clipId', deleteClip);
router.get('/projects/:projectId/clips/:clipId/thumbnail', serveClipThumbnail);

// Exports
router.get('/exports', listExports);
router.post('/projects/:projectId/clips/:clipId/export', exportSingleClip);
router.post('/projects/:projectId/export-batch', exportBatchClips);
router.get('/exports/:exportId/download', downloadExportFile);

export default router;
