import React, { useEffect, useState } from 'react';
import { Activity, BarChart3, CheckCircle2, Info, Loader2, RotateCcw, Square, XCircle } from 'lucide-react';
import SignalAnalysisChart from '../components/SignalAnalysisChart.jsx';
import { formatEta } from '../utils/format.js';

export default function AnalysisPage({
  project,
  clips = [],
  activeJob,
  onCancel,
  onRetry,
  onGoToResults,
  onOpenEditor
}) {
  const [nowMs, setNowMs] = useState(Date.now());
  const isRunning = Boolean(activeJob && (activeJob.status === 'queued' || activeJob.status === 'running'));

  useEffect(() => {
    if (!isRunning) return undefined;
    const id = setInterval(() => setNowMs(Date.now()), 1000);
    return () => clearInterval(id);
  }, [isRunning]);

  if (!project) {
    return (
      <div className="notice-bar">
        Select or import a project first to view analysis progress.
      </div>
    );
  }

  const job = activeJob;
  const details = job?.stageDetails || {};
  const progress = Math.round(job?.progress ?? (project.status === 'ready' ? 100 : 0));
  const isDone = project.status === 'ready' && !isRunning;
  const isError = project.status === 'error' || job?.status === 'failed';
  const isCancelled = project.status === 'cancelled' || job?.status === 'cancelled';

  const summary = project.analysisSummary;
  const elapsedSec = job?.createdAt
    ? Math.max(0, Math.round(((isRunning ? nowMs : new Date(job.updatedAt || nowMs).getTime()) - new Date(job.createdAt).getTime()) / 1000))
    : null;
  const speedRatio = isDone && elapsedSec && elapsedSec > 0 && project.duration > 0
    ? (project.duration / elapsedSec).toFixed(1)
    : null;

  const stages = [
    ...(details.downloadStatus ? [{
      label: 'Link Video Download',
      desc: 'Fetching video stream locally with SSRF validation and FFprobe stream check',
      status: details.downloadStatus
    }] : []),
    {
      label: 'Audio Signal Analysis',
      desc: 'Streaming 16kHz PCM RMS loudness, dBFS peaks, speech-band energy (300–3400Hz) & intensity jumps',
      status: details.audioStatus || (isDone ? 'done' : 'pending')
    },
    {
      label: 'Silence & Pause Detection',
      desc: 'FFmpeg adaptive noise-floor silencedetect for dead zones and natural sentence boundaries',
      status: details.silenceStatus || (isDone ? `done (${summary?.silenceCount || 0} pauses)` : 'pending')
    },
    {
      label: 'OpenCV Scene Change Detection',
      desc: 'FFmpeg-accelerated downscaled HSV histogram Bhattacharyya distance, edge transitions & camera cuts',
      status: details.sceneStatus || (isDone ? `done (${summary?.sceneCuts?.length || 0} cuts)` : 'pending')
    },
    {
      label: 'OpenCV Motion Detection',
      desc: 'Dense Farneback optical flow magnitude, p90 local action surges & saliency centroids',
      status: details.motionStatus || (isDone ? `done (${summary?.sampledFrames || 0} frames)` : 'pending')
    },
    {
      label: 'Scoring & Vertical Subject Tracking',
      desc: 'Adaptive signal contrast scoring, non-overlapping boundary snapping & batch Haar/motion tracking',
      status: details.cropStatus || (isDone ? 'done' : 'pending')
    }
  ];

  const renderBadge = (statusStr) => {
    const lower = String(statusStr).toLowerCase();
    if (lower.startsWith('done')) return <span className="badge badge-ok">{statusStr}</span>;
    if (lower.includes('skip') || lower.includes('no audio')) return <span className="badge">{statusStr}</span>;
    if (lower === 'pending') return <span className="badge">Pending</span>;
    return <span className="badge badge-accent">{statusStr}</span>;
  };

  return (
    <div style={{ maxWidth: 1020 }}>
      <div className="page-header">
        <div>
          <h1 className="page-title">Signal Analysis</h1>
          <p className="page-subtitle">
            {project.name} · Local DSP & OpenCV computer vision pipeline
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8 }}>
          {isRunning && (
            <button type="button" className="btn btn-danger" onClick={onCancel}>
              <Square size={13} /> Cancel Processing
            </button>
          )}
          {(isError || isCancelled || project.status === 'imported') && !isRunning && (
            <button type="button" className="btn btn-primary" onClick={onRetry}>
              <RotateCcw size={14} /> {isError || isCancelled ? 'Retry Analysis' : 'Start Analysis'}
            </button>
          )}
          {isDone && (
            <>
              <button type="button" className="btn" onClick={onRetry}>
                <RotateCcw size={14} /> Re-Analyze
              </button>
              <button type="button" className="btn btn-primary" onClick={onGoToResults}>
                View Generated Clips ({clips.length})
              </button>
            </>
          )}
        </div>
      </div>

      <div className="notice-bar" style={{ marginBottom: 18 }}>
        <Info size={16} color="var(--accent)" style={{ flexShrink: 0 }} />
        <span>
          Algorithmic Detection Notice: Highlights are ranked from measurable acoustic energy, speech-band cadence, optical flow motion, and scene transitions. Traditional DSP/CV does not infer semantic conversation meaning.
        </span>
      </div>

      <div className="panel" style={{ marginBottom: 18 }}>
        <div className="panel-body">
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
            <div style={{ display: 'flex', alignItems: 'center', gap: 8, fontWeight: 500 }}>
              {isRunning && <Loader2 size={16} className="spin" color="var(--accent)" />}
              {isDone && <CheckCircle2 size={16} color="var(--success)" />}
              {isError && <XCircle size={16} color="var(--danger)" />}
              <span>{job?.stage || (isDone ? 'Analysis Complete' : project.status)}</span>
            </div>
            <div className="mono" style={{ fontSize: 13 }}>
              {progress}%
              {elapsedSec !== null ? ` · ${elapsedSec}s elapsed` : ''}
              {isRunning ? ` · ETA ${formatEta(job?.etaSeconds)}` : ''}
              {speedRatio ? ` · ${speedRatio}x realtime` : ''}
            </div>
          </div>

          <div className="progress-track">
            <div className="progress-fill" style={{ width: `${progress}%` }} />
          </div>

          {(isError || project.errorMessage) && !isRunning && (
            <div className="notice-bar error" style={{ marginTop: 14 }}>
              {job?.errorMessage || project.errorMessage}
            </div>
          )}
        </div>
      </div>

      {isDone && summary?.timeline?.length > 0 && (
        <div className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <BarChart3 size={15} color="var(--accent)" />
              <strong>Signal Telemetry & Highlight Map</strong>
            </div>
            <span className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
              {summary.sampledFrames || 0} CV frames · {summary.speechMode || 'acoustic-vad'}
            </span>
          </div>
          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 16 }}>
            <div style={{ display: 'grid', gridTemplateColumns: 'repeat(5, minmax(0, 1fr))', gap: 12 }}>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Peak Loudness</div>
                <div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>
                  {summary.peakDb !== undefined
                    ? (summary.peakDb > -90 ? `${summary.peakDb} dBFS` : 'No Audio')
                    : (project.hasAudio ? '—' : 'No Audio')}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Noise Floor</div>
                <div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>
                  {summary.noiseFloorDb > -90 ? `${summary.noiseFloorDb} dBFS` : '—'}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Avg Visual Motion</div>
                <div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>
                  {Math.round((summary.meanMotion || 0) * 100)}%
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Scene Cuts</div>
                <div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>
                  {summary.sceneCuts?.length || 0}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11, color: 'var(--text-secondary)' }}>Silence / Pauses</div>
                <div className="mono" style={{ fontSize: 15, fontWeight: 600 }}>
                  {summary.silenceDurationTotal ?? 0}s ({summary.silenceCount || 0})
                </div>
              </div>
            </div>

            <SignalAnalysisChart
              duration={project.duration}
              timeline={summary.timeline}
              sceneCuts={summary.sceneCuts || []}
              silenceIntervals={summary.silenceIntervals || []}
              clips={clips}
              onSelectClip={(clipId) => onOpenEditor && onOpenEditor(clipId)}
            />
          </div>
        </div>
      )}

      <div className="panel">
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Activity size={15} />
            <strong>Detector Modules</strong>
          </div>
        </div>
        <div style={{ display: 'flex', flexDirection: 'column' }}>
          {stages.map((st, idx) => (
            <div
              key={st.label}
              style={{
                padding: '14px 18px',
                borderBottom: idx < stages.length - 1 ? '1px solid var(--border)' : 'none',
                display: 'flex',
                alignItems: 'center',
                justifyContent: 'space-between',
                gap: 16
              }}
            >
              <div>
                <div style={{ fontWeight: 500 }}>{st.label}</div>
                <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginTop: 2 }}>{st.desc}</div>
              </div>
              {renderBadge(st.status)}
            </div>
          ))}
        </div>
      </div>
    </div>
  );
}
