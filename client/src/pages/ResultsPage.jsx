import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  BarChart3,
  CheckSquare,
  Download,
  Info,
  Play,
  RefreshCw,
  Scissors,
  SlidersHorizontal,
  Square,
  Trash2,
  X
} from 'lucide-react';
import ExportModal from '../components/ExportModal.jsx';
import SignalAnalysisChart from '../components/SignalAnalysisChart.jsx';
import { api } from '../services/api.js';
import { formatTime, interpolateCropPosition } from '../utils/format.js';

const PRESET_DURATIONS = [15, 30, 45, 60, 90];

function QuickPreviewModal({ project, clip, onClose, onOpenEditor }) {
  const videoRef = useRef(null);
  const [curTime, setCurTime] = useState(clip?.startTime || 0);

  useEffect(() => {
    const v = videoRef.current;
    if (!v || !clip) return;
    v.currentTime = clip.startTime;
    v.playbackRate = clip.playbackSpeed || 1;
    v.play().catch(() => {});
  }, [clip]);

  if (!clip || !project) return null;

  const relT = Math.max(0, curTime - clip.startTime);
  const { xNorm } = clip.cropMode === 'center'
    ? { xNorm: 0.5 }
    : clip.cropMode === 'manual'
      ? { xNorm: clip.manualCropX }
      : interpolateCropPosition(clip.cropKeyframes, relT, clip.manualCropX, clip.manualCropY);

  const ratioMap = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 };
  const targetRatio = ratioMap[clip.aspectRatio] || (project.width / Math.max(1, project.height));
  const srcRatio = project.width / Math.max(1, project.height);
  const showHBox = srcRatio > targetRatio + 0.02;
  const boxW = showHBox ? (targetRatio / srcRatio) * 100 : 100;
  const leftPct = showHBox ? Math.max(0, Math.min(100 - boxW, xNorm * 100 - boxW / 2)) : 0;

  return (
    <div style={{
      position: 'fixed', inset: 0, background: 'rgba(0,0,0,0.8)',
      display: 'flex', alignItems: 'center', justifyContent: 'center', zIndex: 55, padding: 24
    }}>
      <div className="panel" style={{ width: '100%', maxWidth: 780 }}>
        <div className="panel-header">
          <div>
            <strong>{clip.title}</strong>
            <span className="mono" style={{ marginLeft: 10, fontSize: 12, color: 'var(--text-secondary)' }}>
              {formatTime(clip.startTime)} – {formatTime(clip.endTime)} ({clip.duration.toFixed(1)}s)
            </span>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button type="button" className="btn btn-sm" onClick={() => onOpenEditor(clip.id)}>
              <Scissors size={13} /> Open in Editor
            </button>
            <button type="button" className="btn btn-sm" onClick={onClose}><X size={14} /></button>
          </div>
        </div>
        <div className="panel-body" style={{ display: 'flex', justifyContent: 'center', background: '#080808' }}>
          <div style={{ position: 'relative', display: 'inline-block', maxWidth: '100%' }}>
            <video
              ref={videoRef}
              src={`/api/projects/${project.id}/video`}
              controls
              style={{ maxHeight: '62vh', maxWidth: '100%', display: 'block' }}
              onTimeUpdate={(e) => {
                const t = e.currentTarget.currentTime;
                setCurTime(t);
                if (t >= clip.endTime || t < clip.startTime - 0.5) {
                  e.currentTarget.currentTime = clip.startTime;
                }
              }}
            />
            {showHBox && (
              <div style={{
                position: 'absolute',
                top: 0,
                bottom: 0,
                left: `${leftPct}%`,
                width: `${boxW}%`,
                border: '2px solid var(--accent)',
                boxShadow: '0 0 0 9999px rgba(0,0,0,0.55)',
                pointerEvents: 'none'
              }} />
            )}
          </div>
        </div>
      </div>
    </div>
  );
}

export default function ResultsPage({
  project,
  clips = [],
  exportsList = [],
  settings = {},
  capabilities = {},
  activeJob = null,
  onOpenEditor,
  onClipDeleted,
  onRefreshProject
}) {
  const [selectedIds, setSelectedIds] = useState(new Set());
  const [showRegen, setShowRegen] = useState(false);
  const [showSignalMap, setShowSignalMap] = useState(true);
  const [sortBy, setSortBy] = useState('score');
  const [minScore, setMinScore] = useState(0);
  const [regenDuration, setRegenDuration] = useState(settings.defaultClipDuration || 30);
  const [regenSensitivity, setRegenSensitivity] = useState(settings.highlightSensitivity || 0.52);
  const [regenSpacing, setRegenSpacing] = useState(settings.minClipSpacingSeconds || 15);
  const [regenerating, setRegenerating] = useState(false);
  const [previewClip, setPreviewClip] = useState(null);
  const [exportClips, setExportClips] = useState(null);
  const [error, setError] = useState('');

  if (!project) {
    return <div className="notice-bar">No active project selected.</div>;
  }

  const toggleSelect = (id) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const selectAll = () => {
    if (selectedIds.size === clips.length) setSelectedIds(new Set());
    else setSelectedIds(new Set(clips.map((c) => c.id)));
  };

  const handleRegenerate = async () => {
    setError('');
    setRegenerating(true);
    try {
      await api.regenerateClips(project.id, {
        defaultClipDuration: Number(regenDuration),
        highlightSensitivity: Number(regenSensitivity),
        minClipSpacingSeconds: Number(regenSpacing)
      });
      setShowRegen(false);
      if (onRefreshProject) onRefreshProject();
    } catch (err) {
      setError(err.message);
    } finally {
      setRegenerating(false);
    }
  };

  const handleDelete = async (clipId) => {
    try {
      await api.deleteClip(project.id, clipId);
      setSelectedIds((prev) => {
        const next = new Set(prev);
        next.delete(clipId);
        return next;
      });
      if (onClipDeleted) onClipDeleted(clipId);
    } catch (err) {
      setError(err.message);
    }
  };

  const displayedClips = useMemo(() => {
    const filtered = clips.filter((c) => (c.highlightScore || 0) >= minScore);
    return sortBy === 'time'
      ? [...filtered].sort((a, b) => a.startTime - b.startTime)
      : [...filtered].sort((a, b) => b.highlightScore - a.highlightScore);
  }, [clips, sortBy, minScore]);

  const selectedList = displayedClips.filter((c) => selectedIds.has(c.id));

  return (
    <div>
      <div className="page-header">
        <div>
          <h1 className="page-title">Detected Highlights ({displayedClips.length}{displayedClips.length !== clips.length ? ` of ${clips.length}` : ''})</h1>
          <p className="page-subtitle">
            {project.name} · Ranked by normalized DSP & OpenCV signal score
          </p>
        </div>

        <div style={{ display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' }}>
          {project.analysisSummary?.timeline?.length > 0 && (
            <button type="button" className={`btn ${showSignalMap ? 'btn-accent' : ''}`} onClick={() => setShowSignalMap((v) => !v)}>
              <BarChart3 size={14} /> Signal Map
            </button>
          )}
          <button type="button" className="btn" onClick={() => setShowRegen((v) => !v)}>
            <SlidersHorizontal size={14} /> Regenerate Presets
          </button>
          <button type="button" className="btn" onClick={selectAll} disabled={clips.length === 0}>
            {selectedIds.size === clips.length && clips.length > 0 ? <CheckSquare size={14} /> : <Square size={14} />}
            {selectedIds.size > 0 ? `${selectedIds.size} Selected` : 'Select All'}
          </button>
          <button
            type="button"
            className="btn btn-primary"
            disabled={displayedClips.length === 0}
            onClick={() => setExportClips(selectedList.length > 0 ? selectedList : displayedClips)}
          >
            <Download size={14} />
            {selectedList.length > 0 ? `Export Selected (${selectedList.length})` : `Batch Export (${displayedClips.length})`}
          </button>
        </div>
      </div>

      {error && <div className="notice-bar error" style={{ marginBottom: 16 }}>{error}</div>}

      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 14, flexWrap: 'wrap', marginBottom: 14 }}>
        <div className="notice-bar" style={{ flex: 1, minWidth: 300 }}>
          <Info size={15} color="var(--accent)" style={{ flexShrink: 0 }} />
          <span>
            Algorithmic Detection (AI-Free): Scores reflect measurable loudness, speech-band modulation, optical flow motion, and scene transitions — not semantic conversation understanding.
          </span>
        </div>

        <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
          <div className="pill-group">
            <button type="button" className={`pill ${sortBy === 'score' ? 'active' : ''}`} onClick={() => setSortBy('score')}>
              Top Score
            </button>
            <button type="button" className={`pill ${sortBy === 'time' ? 'active' : ''}`} onClick={() => setSortBy('time')}>
              Timeline Order
            </button>
          </div>
          <label style={{ display: 'flex', alignItems: 'center', gap: 6, fontSize: 12, color: 'var(--text-secondary)' }}>
            <span>Min Score:</span>
            <input
              type="range"
              min="0"
              max="80"
              step="5"
              style={{ width: 80 }}
              value={minScore}
              onChange={(e) => setMinScore(Number(e.target.value))}
            />
            <span className="mono" style={{ width: 22 }}>{minScore}</span>
          </label>
        </div>
      </div>

      {showSignalMap && project.analysisSummary?.timeline?.length > 0 && (
        <div className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-body" style={{ padding: '14px 16px' }}>
            <SignalAnalysisChart
              duration={project.duration}
              timeline={project.analysisSummary.timeline}
              sceneCuts={project.analysisSummary.sceneCuts || []}
              silenceIntervals={project.analysisSummary.silenceIntervals || []}
              clips={displayedClips}
              onSelectClip={(clipId) => onOpenEditor(clipId)}
            />
          </div>
        </div>
      )}

      {showRegen && (
        <div className="panel" style={{ marginBottom: 18 }}>
          <div className="panel-body" style={{ display: 'flex', flexWrap: 'wrap', gap: 18, alignItems: 'flex-end' }}>
            <div className="form-field">
              <label className="form-label">Target Duration</label>
              <div className="pill-group">
                {PRESET_DURATIONS.map((d) => (
                  <button
                    key={d}
                    type="button"
                    className={`pill ${Number(regenDuration) === d ? 'active' : ''}`}
                    onClick={() => setRegenDuration(d)}
                  >
                    {d}s
                  </button>
                ))}
                <input
                  type="number"
                  min="4"
                  max="300"
                  className="input mono"
                  style={{ width: 68, padding: '4px 8px' }}
                  value={regenDuration}
                  onChange={(e) => setRegenDuration(Number(e.target.value) || 30)}
                />
              </div>
            </div>

            <div className="form-field" style={{ width: 180 }}>
              <label className="form-label">
                <span>Sensitivity</span>
                <span className="mono">{Math.round(regenSensitivity * 100)}%</span>
              </label>
              <input
                type="range"
                min="0.1"
                max="1.0"
                step="0.05"
                value={regenSensitivity}
                onChange={(e) => setRegenSensitivity(Number(e.target.value))}
              />
            </div>

            <div className="form-field" style={{ width: 170 }}>
              <label className="form-label">
                <span>Min Spacing</span>
                <span className="mono">{regenSpacing}s</span>
              </label>
              <input
                type="range"
                min="4"
                max="90"
                step="1"
                value={regenSpacing}
                onChange={(e) => setRegenSpacing(Number(e.target.value))}
              />
            </div>

            <button type="button" className="btn btn-primary" onClick={handleRegenerate} disabled={regenerating}>
              <RefreshCw size={14} /> {regenerating ? 'Regenerating...' : 'Apply & Regenerate'}
            </button>
          </div>
        </div>
      )}

      {displayedClips.length === 0 ? (
        <div className="panel panel-body" style={{ textAlign: 'center', padding: 48, color: 'var(--text-secondary)' }}>
          {clips.length === 0
            ? 'No clips generated yet. Run signal analysis or lower highlight sensitivity and regenerate.'
            : 'No clips match the current Min Score filter.'}
        </div>
      ) : (
        <div className="clips-grid">
          {displayedClips.map((clip) => {
            const isSelected = selectedIds.has(clip.id);
            const b = clip.scoreBreakdown || {};
            return (
              <div key={clip.id} className={`clip-card ${isSelected ? 'selected' : ''}`}>
                <div className="clip-thumb-wrap">
                  {clip.thumbnailUrl ? (
                    <img src={clip.thumbnailUrl} alt={clip.title} />
                  ) : (
                    <div style={{ height: '100%', display: 'flex', alignItems: 'center', justifyContent: 'center', color: 'var(--text-muted)' }}>
                      No thumbnail
                    </div>
                  )}
                  <label style={{
                    position: 'absolute', top: 8, left: 8,
                    background: 'rgba(16,16,16,0.85)', borderRadius: 4, padding: '3px 5px',
                    display: 'inline-flex', cursor: 'pointer', border: '1px solid var(--border)'
                  }}>
                    <input
                      type="checkbox"
                      checked={isSelected}
                      onChange={() => toggleSelect(clip.id)}
                    />
                  </label>
                  <div className="clip-score-tag">Score {clip.highlightScore}</div>
                  <div className="clip-time-tag">
                    {formatTime(clip.startTime)} – {formatTime(clip.endTime)} · {clip.duration.toFixed(1)}s
                  </div>
                </div>

                <div style={{ padding: '12px 14px', display: 'flex', flexDirection: 'column', flex: 1 }}>
                  <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 8 }}>
                    <strong style={{ fontSize: 13.5 }}>{clip.title}</strong>
                    <span className="badge">{clip.aspectRatio} · {clip.cropMode}</span>
                  </div>

                  <div className="signal-bars">
                    {[
                      { label: 'Aud', val: b.audioIntensity || 0 },
                      { label: 'Mot', val: b.motionIntensity || 0 },
                      { label: 'Scn', val: b.sceneChanges || 0 },
                      { label: 'Spch', val: b.speechActivity || 0 },
                      { label: 'Var', val: b.audioVariation || 0 }
                    ].map((bar) => (
                      <div key={bar.label} className="signal-bar-item">
                        <span className="signal-bar-label">{bar.label}</span>
                        <div className="signal-bar-track">
                          <div className="signal-bar-fill" style={{ width: `${Math.round(bar.val * 100)}%` }} />
                        </div>
                      </div>
                    ))}
                  </div>

                  <div style={{ fontSize: 12, color: 'var(--text-secondary)', marginBottom: 10 }}>
                    {(clip.detectionReasons || []).slice(0, 2).join(' · ')}
                  </div>

                  {clip.transcriptExcerpt && (
                    <div style={{
                      fontSize: 11.5, color: 'var(--text-secondary)',
                      padding: '6px 8px', background: 'var(--bg)', borderRadius: 4,
                      border: '1px solid var(--border)', marginBottom: 10
                    }}>
                      "{clip.transcriptExcerpt}"
                    </div>
                  )}

                  <div style={{ display: 'flex', gap: 6, marginTop: 'auto', paddingTop: 6 }}>
                    <button type="button" className="btn btn-sm" onClick={() => setPreviewClip(clip)}>
                      <Play size={12} /> Preview
                    </button>
                    <button type="button" className="btn btn-sm" onClick={() => onOpenEditor(clip.id)}>
                      <Scissors size={12} /> Edit
                    </button>
                    <button type="button" className="btn btn-sm btn-accent" onClick={() => setExportClips([clip])}>
                      <Download size={12} /> Export
                    </button>
                    <button
                      type="button"
                      className="btn btn-sm"
                      style={{ marginLeft: 'auto' }}
                      onClick={() => handleDelete(clip.id)}
                      title="Delete clip"
                    >
                      <Trash2 size={12} />
                    </button>
                  </div>
                </div>
              </div>
            );
          })}
        </div>
      )}

      <QuickPreviewModal
        project={project}
        clip={previewClip}
        onClose={() => setPreviewClip(null)}
        onOpenEditor={(clipId) => {
          setPreviewClip(null);
          onOpenEditor(clipId);
        }}
      />

      <ExportModal
        isOpen={Boolean(exportClips)}
        onClose={() => setExportClips(null)}
        project={project}
        clips={exportClips || []}
        settings={settings}
        capabilities={capabilities}
        activeJob={activeJob}
        recentExports={exportsList}
      />
    </div>
  );
}
