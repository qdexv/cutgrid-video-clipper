import React, { useState } from 'react';
import { Download, Film, X } from 'lucide-react';
import { api } from '../services/api.js';

export default function ExportModal({
  isOpen,
  onClose,
  project,
  clips = [],
  settings = {},
  capabilities = {},
  activeJob = null,
  recentExports = [],
  onExportStarted
}) {
  const defaultRatio = clips.length === 1 && clips[0].aspectRatio
    ? clips[0].aspectRatio
    : (settings.defaultExportAspectRatio || '9:16');

  const [aspectRatio, setAspectRatio] = useState(defaultRatio);
  const [resolution, setResolution] = useState(settings.defaultExportResolution || '1080p');
  const [format, setFormat] = useState(settings.defaultExportFormat || 'mp4');
  const [bitrate, setBitrate] = useState(settings.defaultExportBitrate || '6M');
  const [fps, setFps] = useState(settings.defaultExportFps || 'source');
  const [outputDir, setOutputDir] = useState(settings.defaultOutputDir || '');
  const [hardwareAcceleration, setHardwareAcceleration] = useState(
    settings.hardwareAcceleration !== undefined ? Boolean(settings.hardwareAcceleration) : true
  );
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [submittedJobId, setSubmittedJobId] = useState(null);

  if (!isOpen || !project) return null;

  const isBatch = clips.length > 1;
  const currentJob = activeJob && activeJob.id === submittedJobId ? activeJob : null;
  const isExporting = currentJob && (currentJob.status === 'queued' || currentJob.status === 'running');

  const handleStartExport = async (e) => {
    e.preventDefault();
    setError('');
    setSubmitting(true);
    try {
      const payload = {
        aspectRatio,
        resolution,
        format,
        bitrate,
        fps,
        outputDir: outputDir.trim() || undefined,
        hardwareAcceleration
      };

      let res;
      if (isBatch) {
        res = await api.exportBatch(project.id, {
          ...payload,
          clipIds: clips.map((c) => c.id)
        });
      } else {
        res = await api.exportClip(project.id, clips[0].id, payload);
      }

      setSubmittedJobId(res.job.id);
      if (onExportStarted) onExportStarted(res);
    } catch (err) {
      setError(err.message || 'Failed to start export');
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div style={{
      position: 'fixed',
      inset: 0,
      background: 'rgba(0,0,0,0.72)',
      display: 'flex',
      alignItems: 'center',
      justifyContent: 'center',
      zIndex: 50,
      padding: 20
    }}>
      <div className="panel" style={{ width: '100%', maxWidth: 540 }}>
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Film size={16} />
            <strong>{isBatch ? `Batch Export (${clips.length} clips)` : `Export Clip: ${clips[0]?.title}`}</strong>
          </div>
          <button type="button" className="btn btn-sm" onClick={onClose} aria-label="Close export modal">
            <X size={14} />
          </button>
        </div>

        <form onSubmit={handleStartExport} className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          {error && <div className="notice-bar error">{error}</div>}

          <div className="grid-2">
            <div className="form-field">
              <label className="form-label">Aspect Ratio</label>
              <select className="select" value={aspectRatio} onChange={(e) => setAspectRatio(e.target.value)}>
                <option value="9:16">9:16 Vertical</option>
                <option value="16:9">16:9 Landscape</option>
                <option value="1:1">1:1 Square</option>
                <option value="original">Original ({project.width}x{project.height})</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label">Resolution</label>
              <select className="select" value={resolution} onChange={(e) => setResolution(e.target.value)}>
                <option value="1080p">1080p Full HD</option>
                <option value="720p">720p HD</option>
                <option value="480p">480p SD</option>
                <option value="original">Original Resolution</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label">Format</label>
              <select className="select" value={format} onChange={(e) => setFormat(e.target.value)}>
                <option value="mp4">MP4 (H.264 / AAC)</option>
                <option value="webm" disabled={capabilities.webmSupported === false}>
                  WebM (VP9 / Opus) {capabilities.webmSupported === false ? '(Unsupported)' : ''}
                </option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label">Target Bitrate</label>
              <select className="select" value={bitrate} onChange={(e) => setBitrate(e.target.value)}>
                <option value="2M">2 Mbps (Compact)</option>
                <option value="4M">4 Mbps (Balanced)</option>
                <option value="6M">6 Mbps (High)</option>
                <option value="10M">10 Mbps (Master)</option>
                <option value="16M">16 Mbps (Archival)</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label">Frame Rate</label>
              <select className="select" value={fps} onChange={(e) => setFps(e.target.value)}>
                <option value="source">Match Source ({project.fps} fps)</option>
                <option value="24">24 fps</option>
                <option value="30">30 fps</option>
                <option value="60">60 fps</option>
              </select>
            </div>

            <div className="form-field">
              <label className="form-label">Encoder Mode</label>
              <label style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={hardwareAcceleration}
                  onChange={(e) => setHardwareAcceleration(e.target.checked)}
                />
                <span>
                  Hardware Accel ({capabilities.preferredHwEncoder || 'CPU Fallback'})
                </span>
              </label>
            </div>
          </div>

          <div className="form-field">
            <label className="form-label">Output Folder</label>
            <input
              type="text"
              className="input mono"
              value={outputDir}
              onChange={(e) => setOutputDir(e.target.value)}
              placeholder="Default local exports directory"
            />
          </div>

          {currentJob && (
            <div className="panel" style={{ background: 'var(--bg)', padding: 12 }}>
              <div style={{ display: 'flex', justifyContent: 'space-between', marginBottom: 6, fontSize: 12 }}>
                <span>{currentJob.stage || currentJob.status}</span>
                <span className="mono">{Math.round(currentJob.progress || 0)}%</span>
              </div>
              <div className="progress-track">
                <div className="progress-fill" style={{ width: `${currentJob.progress || 0}%` }} />
              </div>
              {currentJob.status === 'failed' && (
                <div style={{ color: 'var(--danger)', fontSize: 12, marginTop: 6 }}>{currentJob.errorMessage}</div>
              )}
            </div>
          )}

          {recentExports.length > 0 && currentJob?.status === 'completed' && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6, maxHeight: 140, overflowY: 'auto' }}>
              {recentExports.slice(0, clips.length).map((exp) => (
                <div key={exp.id} style={{
                  display: 'flex', alignItems: 'center', justifyContent: 'space-between',
                  padding: '6px 10px', border: '1px solid var(--border)', borderRadius: 5, fontSize: 12
                }}>
                  <span className="mono" style={{ overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                    {exp.filename} ({exp.encoderUsed})
                  </span>
                  {exp.downloadUrl && (
                    <a className="btn btn-sm" href={exp.downloadUrl} download>
                      <Download size={12} /> Download
                    </a>
                  )}
                </div>
              ))}
            </div>
          )}

          <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10, marginTop: 4 }}>
            <button type="button" className="btn" onClick={onClose}>Close</button>
            <button type="submit" className="btn btn-primary" disabled={submitting || isExporting}>
              {isExporting ? 'Exporting...' : (isBatch ? `Export ${clips.length} Clips` : 'Export Clip')}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
