import express from 'express';
import { getDb } from '../database/db.js';
import { detectSystemCapabilities } from '../processors/videoProcessor.js';
import { jobManager } from '../services/jobManager.js';

const router = express.Router();

function checkDbOk() {
  try {
    const db = getDb();
    db.prepare('SELECT 1 AS ok').get();
    return true;
  } catch {
    return false;
  }
}

router.get(['/', '/live'], async (req, res) => {
  const dbOk = checkDbOk();
  const status = dbOk ? 'ok' : 'degraded';
  res.status(dbOk ? 200 : 503).json({
    status,
    service: 'cutgrid-local-clipper',
    uptimeSeconds: Math.round(process.uptime()),
    db: dbOk ? 'ok' : 'error',
    activeJobs: jobManager.running.size,
    queuedJobs: jobManager.queue.length,
    timestamp: new Date().toISOString()
  });
});

router.get('/ready', async (req, res) => {
  const dbOk = checkDbOk();
  const capabilities = await detectSystemCapabilities();
  const ready = dbOk && capabilities.ffmpegOk && capabilities.ffprobeOk && capabilities.pythonOk;
  res.status(ready ? 200 : 503).json({
    status: ready ? 'ready' : 'unavailable',
    db: dbOk ? 'ok' : 'error',
    capabilities,
    activeJobs: jobManager.running.size,
    queuedJobs: jobManager.queue.length,
    timestamp: new Date().toISOString()
  });
});

export default router;
