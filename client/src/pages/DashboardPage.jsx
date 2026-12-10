import React, { useState } from 'react';
import { Download, FolderOpen, Plus, Scissors, Trash2, Upload } from 'lucide-react';
import { formatBytes, formatTime } from '../utils/format.js';

export default function DashboardPage({
  projects = [],
  exportsList = [],
  onNavigate,
  onOpenProject,
  onDeleteProject
}) {
  const [confirmDeleteId, setConfirmDeleteId] = useState(null);

  const totalClips = projects.reduce((sum, p) => sum + (p.clipCount || 0), 0);
  const completedExports = exportsList.filter((e) => e.status === 'completed').length;

  const statusBadge = (status) => {
    if (status === 'ready') return <span className="badge badge-ok">Ready</span>;
    if (status === 'analyzing' || status === 'downloading') {
      return <span className="badge badge-accent">{status === 'downloading' ? 'Downloading' : 'Analyzing'}</span>;
    }
    if (status === 'error') return <span className="badge badge-err">Error</span>;
    if (status === 'cancelled') return <span className="badge">Cancelled</span>;
    return <span className="badge">Imported</span>;
  };

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Projects</h1>
          <p className="page-subtitle">
            Local signal-driven highlight detection and short-form extraction. No cloud upload or API keys.
          </p>
        </div>
        <button type="button" className="btn btn-primary" onClick={() => onNavigate('import')}>
          <Plus size={15} /> New Project / Import Video
        </button>
      </div>

      <div className="grid-3" style={{ marginBottom: 22 }}>
        <div className="panel panel-body" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Local Projects</div>
          <div className="mono" style={{ fontSize: 22, fontWeight: 600, marginTop: 4 }}>{projects.length}</div>
        </div>
        <div className="panel panel-body" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Detected Clips</div>
          <div className="mono" style={{ fontSize: 22, fontWeight: 600, marginTop: 4 }}>{totalClips}</div>
        </div>
        <div className="panel panel-body" style={{ padding: '14px 18px' }}>
          <div style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Completed Exports</div>
          <div className="mono" style={{ fontSize: 22, fontWeight: 600, marginTop: 4 }}>{completedExports}</div>
        </div>
      </div>

      <div className="panel" style={{ marginBottom: 22 }}>
        <div className="panel-header">
          <strong>Recent Projects</strong>
          <button type="button" className="btn btn-sm" onClick={() => onNavigate('import')}>
            <Upload size={13} /> Import Video
          </button>
        </div>

        {projects.length === 0 ? (
          <div className="panel-body" style={{ textAlign: 'center', padding: '44px 20px', color: 'var(--text-secondary)' }}>
            <Scissors size={26} style={{ marginBottom: 10, opacity: 0.6 }} />
            <div style={{ marginBottom: 14 }}>No projects yet. Import a local video to detect highlights and extract clips.</div>
            <button type="button" className="btn btn-primary" onClick={() => onNavigate('import')}>
              Import First Video
            </button>
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Project</th>
                <th>Video Specs</th>
                <th>Duration</th>
                <th>Clips</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Actions</th>
              </tr>
            </thead>
            <tbody>
              {projects.map((p) => (
                <tr key={p.id}>
                  <td>
                    <div style={{ fontWeight: 500 }}>{p.name}</div>
                    <div className="mono" style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
                      {p.originalFilename} ({formatBytes(p.fileSize)})
                    </div>
                  </td>
                  <td className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
                    {p.width}x{p.height} · {p.fps}fps {p.isVfr ? '· VFR' : ''} {!p.hasAudio ? '· No Audio' : ''}
                  </td>
                  <td className="mono">{formatTime(p.duration, false)}</td>
                  <td className="mono">{p.clipCount || 0}</td>
                  <td>{statusBadge(p.status)}</td>
                  <td style={{ textAlign: 'right' }}>
                    <div style={{ display: 'inline-flex', gap: 6 }}>
                      <button
                        type="button"
                        className="btn btn-sm"
                        onClick={() => onOpenProject(p, p.status === 'ready' ? 'results' : (p.status === 'analyzing' || p.status === 'downloading') ? 'analysis' : 'import')}
                      >
                        <FolderOpen size={13} /> Open
                      </button>
                      {confirmDeleteId === p.id ? (
                        <button
                          type="button"
                          className="btn btn-sm btn-danger"
                          onClick={() => {
                            onDeleteProject(p.id);
                            setConfirmDeleteId(null);
                          }}
                        >
                          Confirm
                        </button>
                      ) : (
                        <button
                          type="button"
                          className="btn btn-sm"
                          onClick={() => setConfirmDeleteId(p.id)}
                          title="Delete project and local artifacts"
                        >
                          <Trash2 size={13} />
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>

      <div className="panel">
        <div className="panel-header">
          <strong>Processing & Export History</strong>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Latest 20 exports</span>
        </div>
        {exportsList.length === 0 ? (
          <div className="panel-body" style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
            No exports rendered yet.
          </div>
        ) : (
          <table className="data-table">
            <thead>
              <tr>
                <th>Output File</th>
                <th>Format</th>
                <th>Encoder</th>
                <th>Size</th>
                <th>Status</th>
                <th style={{ textAlign: 'right' }}>Download</th>
              </tr>
            </thead>
            <tbody>
              {exportsList.slice(0, 20).map((exp) => (
                <tr key={exp.id}>
                  <td className="mono" style={{ fontSize: 12 }}>{exp.filename}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{exp.aspectRatio} · {exp.resolution} · {exp.format.toUpperCase()}</td>
                  <td className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>{exp.encoderUsed || '—'}</td>
                  <td className="mono" style={{ fontSize: 12 }}>{exp.fileSize ? formatBytes(exp.fileSize) : '—'}</td>
                  <td>
                    <span className={`badge ${exp.status === 'completed' ? 'badge-ok' : exp.status === 'failed' ? 'badge-err' : ''}`}>
                      {exp.status}
                    </span>
                  </td>
                  <td style={{ textAlign: 'right' }}>
                    {exp.downloadUrl && (
                      <a className="btn btn-sm" href={exp.downloadUrl} download>
                        <Download size={12} /> File
                      </a>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </div>
    </div>
  );
}
