import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { MAX_CONCURRENT_JOBS } from '../config/index.js';
import { getDb, mapJobRow } from '../database/db.js';

class JobManager extends EventEmitter {
  constructor() {
    super();
    this.queue = [];
    this.running = new Map(); // jobId -> { abortController, projectId, startedAt }
    this.sseClients = new Map(); // channelKey ('global' | projectId) -> Set<ServerResponse>
  }

  subscribe(channelKey, res) {
    if (!this.sseClients.has(channelKey)) {
      this.sseClients.set(channelKey, new Set());
    }
    this.sseClients.get(channelKey).add(res);
    return () => {
      const set = this.sseClients.get(channelKey);
      if (!set) return;
      set.delete(res);
      if (set.size === 0) this.sseClients.delete(channelKey);
    };
  }

  emitEvent(projectId, eventName, payload) {
    const serialized = `event: ${eventName}\ndata: ${JSON.stringify(payload)}\n\n`;
    const targets = [this.sseClients.get('global'), this.sseClients.get(projectId)];
    for (const set of targets) {
      if (!set) continue;
      for (const res of set) {
        try {
          res.write(serialized);
        } catch {
          set.delete(res);
        }
      }
    }
  }

  createJob(projectId, type, initialStage = 'Queued') {
    const db = getDb();
    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    db.prepare(`
      INSERT INTO jobs (id, project_id, type, status, stage, progress, eta_seconds, stage_details_json, created_at, updated_at)
      VALUES (?, ?, ?, 'queued', ?, 0, NULL, '{}', ?, ?)
    `).run(id, projectId, type, initialStage, now, now);
    const job = this.getJob(id);
    this.emitEvent(projectId, 'job', job);
    return job;
  }

  getJob(jobId) {
    const db = getDb();
    const row = db.prepare('SELECT * FROM jobs WHERE id = ?').get(jobId);
    return mapJobRow(row);
  }

  listProjectJobs(projectId) {
    const db = getDb();
    const rows = db.prepare('SELECT * FROM jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 25').all(projectId);
    return rows.map(mapJobRow);
  }

  updateJob(jobId, patch) {
    const db = getDb();
    const current = this.getJob(jobId);
    if (!current) return null;

    const now = new Date().toISOString();
    const next = {
      status: patch.status ?? current.status,
      stage: patch.stage ?? current.stage,
      progress: patch.progress !== undefined ? Math.max(0, Math.min(100, Number(patch.progress))) : current.progress,
      etaSeconds: patch.etaSeconds !== undefined ? patch.etaSeconds : current.etaSeconds,
      stageDetails: patch.stageDetails ? { ...current.stageDetails, ...patch.stageDetails } : current.stageDetails,
      errorMessage: patch.errorMessage !== undefined ? patch.errorMessage : current.errorMessage
    };

    db.prepare(`
      UPDATE jobs
      SET status = ?, stage = ?, progress = ?, eta_seconds = ?, stage_details_json = ?, error_message = ?, updated_at = ?
      WHERE id = ?
    `).run(
      next.status,
      next.stage,
      next.progress,
      next.etaSeconds,
      JSON.stringify(next.stageDetails),
      next.errorMessage,
      now,
      jobId
    );

    const updated = this.getJob(jobId);
    this.emitEvent(current.projectId, 'job', updated);
    return updated;
  }

  enqueue(projectId, type, initialStage, runner) {
    const job = this.createJob(projectId, type, initialStage);
    const abortController = new AbortController();
    this.queue.push({ jobId: job.id, projectId, abortController, runner });
    this.drainQueue();
    return job;
  }

  drainQueue() {
    while (this.running.size < MAX_CONCURRENT_JOBS && this.queue.length > 0) {
      const item = this.queue.shift();
      if (item.abortController.signal.aborted) {
        this.updateJob(item.jobId, { status: 'cancelled', stage: 'Cancelled', etaSeconds: 0 });
        continue;
      }

      const startedAt = Date.now();
      this.running.set(item.jobId, {
        abortController: item.abortController,
        projectId: item.projectId,
        startedAt
      });

      this.updateJob(item.jobId, { status: 'running', progress: 1 });

      const context = {
        jobId: item.jobId,
        projectId: item.projectId,
        signal: item.abortController.signal,
        reportProgress: (progress, stage, stageDetails = {}, etaSeconds = null) => {
          let computedEta = etaSeconds;
          if (computedEta === null && progress > 3 && progress < 99) {
            const elapsedSec = (Date.now() - startedAt) / 1000;
            computedEta = Math.max(0, Math.round((elapsedSec * (100 - progress)) / progress));
          }
          this.updateJob(item.jobId, {
            progress,
            stage,
            stageDetails,
            etaSeconds: computedEta
          });
        }
      };

      Promise.resolve()
        .then(() => item.runner(context))
        .then((result) => {
          this.running.delete(item.jobId);
          if (item.abortController.signal.aborted) {
            this.updateJob(item.jobId, { status: 'cancelled', stage: 'Cancelled', etaSeconds: 0 });
          } else {
            this.updateJob(item.jobId, {
              status: 'completed',
              stage: 'Completed',
              progress: 100,
              etaSeconds: 0,
              stageDetails: result && typeof result === 'object' ? result : {}
            });
          }
          this.drainQueue();
        })
        .catch((err) => {
          this.running.delete(item.jobId);
          if (err?.name === 'AbortError' || item.abortController.signal.aborted) {
            this.updateJob(item.jobId, {
              status: 'cancelled',
              stage: 'Cancelled by user',
              etaSeconds: 0
            });
          } else {
            this.updateJob(item.jobId, {
              status: 'failed',
              stage: 'Failed',
              etaSeconds: 0,
              errorMessage: err?.message || 'Unknown processing error'
            });
          }
          this.drainQueue();
        });
    }
  }

  cancelJob(jobId) {
    const runningItem = this.running.get(jobId);
    if (runningItem) {
      runningItem.abortController.abort();
      this.updateJob(jobId, { status: 'cancelled', stage: 'Cancelling...', etaSeconds: 0 });
      return true;
    }

    const queuedIdx = this.queue.findIndex((item) => item.jobId === jobId);
    if (queuedIdx !== -1) {
      const [item] = this.queue.splice(queuedIdx, 1);
      item.abortController.abort();
      this.updateJob(jobId, { status: 'cancelled', stage: 'Cancelled', etaSeconds: 0 });
      return true;
    }

    return false;
  }

  cancelProjectJobs(projectId) {
    let count = 0;
    for (const [jobId, info] of this.running.entries()) {
      if (info.projectId === projectId) {
        if (this.cancelJob(jobId)) count++;
      }
    }
    for (const item of [...this.queue]) {
      if (item.projectId === projectId) {
        if (this.cancelJob(item.jobId)) count++;
      }
    }
    return count;
  }

  getActiveJobForProject(projectId) {
    const db = getDb();
    const row = db.prepare(`
      SELECT * FROM jobs
      WHERE project_id = ? AND status IN ('queued', 'running')
      ORDER BY created_at DESC LIMIT 1
    `).get(projectId);
    return mapJobRow(row);
  }
}

export const jobManager = new JobManager();
