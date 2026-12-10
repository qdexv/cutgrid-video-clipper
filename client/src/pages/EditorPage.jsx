import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  Crosshair,
  Download,
  Pause,
  Play,
  Plus,
  RefreshCw,
  Repeat,
  SkipBack,
  Trash2,
  ZoomIn,
  ZoomOut
} from 'lucide-react';
import ExportModal from '../components/ExportModal.jsx';
import WaveformTimeline from '../components/WaveformTimeline.jsx';
import { api } from '../services/api.js';
import { formatTime, interpolateCropPosition } from '../utils/format.js';

const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];

export default function EditorPage({
  project,
  clips = [],
  selectedClipId,
  onSelectClip,
  onClipUpdated,
  onClipCreated,
  onClipDeleted,
  settings = {},
  capabilities = {},
  activeJob = null,
  exportsList = []
}) {
  const videoRef = useRef(null);
  const stageRef = useRef(null);

  const [waveformPeaks, setWaveformPeaks] = useState([]);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);
  const [loopClip, setLoopClip] = useState(true);
  const [zoomTimeline, setZoomTimeline] = useState(true);
  const [overlayChannel, setOverlayChannel] = useState('highlightScore');
  const [retracking, setRetracking] = useState(false);
  const [savingMsg, setSavingMsg] = useState('');
  const [error, setError] = useState('');
  const [showExportModal, setShowExportModal] = useState(false);

  const activeClip = useMemo(
    () => clips.find((c) => c.id === selectedClipId) || clips[0] || null,
    [clips, selectedClipId]
  );

  // Local optimistic edit state synced from activeClip
  const [draft, setDraft] = useState(null);
  useEffect(() => {
    if (activeClip) {
      setDraft({ ...activeClip });
    } else {
      setDraft(null);
    }
  }, [activeClip?.id]);

  // Keep draft aligned when keyframes or external changes arrive
  useEffect(() => {
    if (activeClip && draft && activeClip.id === draft.id) {
      setDraft((prev) => ({
        ...prev,
        cropKeyframes: activeClip.cropKeyframes,
        thumbnailUrl: activeClip.thumbnailUrl
      }));
    }
  }, [activeClip?.cropKeyframes, activeClip?.thumbnailUrl]);

  useEffect(() => {
    if (!project) return;
    api.getWaveform(project.id)
      .then((res) => setWaveformPeaks(res.peaks || []))
      .catch(() => setWaveformPeaks([]));
  }, [project?.id]);

  useEffect(() => {
    if (!videoRef.current || !activeClip) return;
    videoRef.current.currentTime = activeClip.startTime;
    setCurrentTime(activeClip.startTime);
    videoRef.current.playbackRate = activeClip.playbackSpeed || 1.0;
  }, [activeClip?.id]);

  useEffect(() => {
    if (videoRef.current && draft) {
      videoRef.current.playbackRate = draft.playbackSpeed || 1.0;
    }
  }, [draft?.playbackSpeed]);

  useEffect(() => {
    if (!project) return undefined;
    const onKeyDown = (e) => {
      const tag = document.activeElement?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;

      if (e.code === 'Space') {
        e.preventDefault();
        togglePlay();
      } else if (e.code === 'ArrowLeft') {
        e.preventDefault();
        const delta = e.shiftKey ? 0.2 : 1.0;
        handleSeek(currentTime - delta);
      } else if (e.code === 'ArrowRight') {
        e.preventDefault();
        const delta = e.shiftKey ? 0.2 : 1.0;
        handleSeek(currentTime + delta);
      } else if (e.key === '[' && draft) {
        e.preventDefault();
        const nextStart = Number(Math.max(0, Math.min(draft.endTime - 0.5, currentTime)).toFixed(2));
        persistPatch({ startTime: nextStart, endTime: draft.endTime });
      } else if (e.key === ']' && draft) {
        e.preventDefault();
        const nextEnd = Number(Math.min(project.duration, Math.max(draft.startTime + 0.5, currentTime)).toFixed(2));
        persistPatch({ startTime: draft.startTime, endTime: nextEnd });
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  });

  if (!project) {
    return <div className="notice-bar" style={{ margin: 24 }}>Open an analyzed project to use the editor.</div>;
  }

  const persistPatch = async (patch) => {
    if (!draft) return;
    setError('');
    setSavingMsg('Saving...');
    try {
      const { clip } = await api.updateClip(project.id, draft.id, patch);
      setDraft(clip);
      if (onClipUpdated) onClipUpdated(clip);
      setSavingMsg('Saved');
      setTimeout(() => setSavingMsg(''), 1500);
    } catch (err) {
      setError(err.message);
      setSavingMsg('');
    }
  };

  const handleSeek = (t) => {
    const clamped = Math.max(0, Math.min(project.duration || 0, t));
    setCurrentTime(clamped);
    if (videoRef.current) videoRef.current.currentTime = clamped;
  };

  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (v.paused) {
      if (draft && (v.currentTime < draft.startTime || v.currentTime >= draft.endTime)) {
        v.currentTime = draft.startTime;
      }
      v.play().catch(() => {});
    } else {
      v.pause();
    }
  };

  const handleTimelineClipChange = (newStart, newEnd, commit) => {
    if (!draft) return;
    const duration = Number((newEnd - newStart).toFixed(2));
    setDraft((prev) => ({ ...prev, startTime: newStart, endTime: newEnd, duration }));
    if (commit) {
      persistPatch({ startTime: newStart, endTime: newEnd });
    }
  };

  const handleCreateManualClip = async () => {
    setError('');
    try {
      const start = Math.max(0, currentTime);
      const end = Math.min(project.duration, start + (settings.defaultClipDuration || 30));
      const { clip } = await api.createClip(project.id, {
        startTime: start,
        endTime: Math.max(start + 1, end),
        title: `Custom Clip (${formatTime(start, false)})`
      });
      if (onClipCreated) onClipCreated(clip);
      onSelectClip(clip.id);
    } catch (err) {
      setError(err.message);
    }
  };

  const handleRetrack = async () => {
    if (!draft) return;
    setRetracking(true);
    setError('');
    try {
      const { clip } = await api.retrackClip(project.id, draft.id);
      setDraft(clip);
      if (onClipUpdated) onClipUpdated(clip);
      setSavingMsg('Crop re-tracked');
      setTimeout(() => setSavingMsg(''), 2000);
    } catch (err) {
      setError(err.message);
    } finally {
      setRetracking(false);
    }
  };

  const handleDeleteCurrent = async () => {
    if (!draft) return;
    try {
      await api.deleteClip(project.id, draft.id);
      if (onClipDeleted) onClipDeleted(draft.id);
    } catch (err) {
      setError(err.message);
    }
  };

  // Compute live crop box geometry inside video stage
  const getCropOverlayStyle = () => {
    if (!draft || draft.aspectRatio === 'original') return null;
    const ratioMap = { '9:16': 9 / 16, '16:9': 16 / 9, '1:1': 1 };
    const targetRatio = ratioMap[draft.aspectRatio];
    if (!targetRatio) return null;

    const srcRatio = project.width / Math.max(1, project.height);
    if (Math.abs(srcRatio - targetRatio) < 0.02) return null;

    const relT = Math.max(0, currentTime - draft.startTime);
    const pos = draft.cropMode === 'center'
      ? { xNorm: 0.5, yNorm: 0.5 }
      : draft.cropMode === 'manual'
        ? { xNorm: draft.manualCropX, yNorm: draft.manualCropY }
        : interpolateCropPosition(draft.cropKeyframes, relT, draft.manualCropX, draft.manualCropY);

    if (srcRatio > targetRatio) {
      const wPct = (targetRatio / srcRatio) * 100;
      const leftPct = Math.max(0, Math.min(100 - wPct, pos.xNorm * 100 - wPct / 2));
      return { left: `${leftPct}%`, top: '0%', width: `${wPct}%`, height: '100%', axis: 'x', spanPct: wPct };
    }
    const hPct = (srcRatio / targetRatio) * 100;
    const topPct = Math.max(0, Math.min(100 - hPct, pos.yNorm * 100 - hPct / 2));
    return { left: '0%', top: `${topPct}%`, width: '100%', height: `${hPct}%`, axis: 'y', spanPct: hPct };
  };

  const overlay = getCropOverlayStyle();

  const handleCropBoxDrag = (e) => {
    if (!overlay || !stageRef.current || !draft) return;
    e.preventDefault();
    const rect = stageRef.current.getBoundingClientRect();
    const startX = e.clientX;
    const startY = e.clientY;
    const origX = draft.manualCropX;
    const origY = draft.manualCropY;

    let latestX = origX;
    let latestY = origY;

    const onMove = (ev) => {
      const dx = (ev.clientX - startX) / Math.max(1, rect.width);
      const dy = (ev.clientY - startY) / Math.max(1, rect.height);
      latestX = Number(Math.max(0, Math.min(1, origX + dx)).toFixed(3));
      latestY = Number(Math.max(0, Math.min(1, origY + dy)).toFixed(3));
      setDraft((prev) => ({
        ...prev,
        cropMode: 'manual',
        manualCropX: latestX,
        manualCropY: latestY
      }));
    };

    const onUp = () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      persistPatch({ cropMode: 'manual', manualCropX: latestX, manualCropY: latestY });
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  return (
    <div className="editor-workspace">
      {/* Left Rail: Clips */}
      <div className="editor-clips-rail">
        <div className="panel-header" style={{ padding: '12px 14px' }}>
          <strong style={{ fontSize: 13 }}>Clips ({clips.length})</strong>
          <button type="button" className="btn btn-sm" onClick={handleCreateManualClip} title="Create manual clip at playhead">
            <Plus size={13} /> New
          </button>
        </div>
        <div className="editor-clips-list">
          {clips.map((c) => (
            <button
              key={c.id}
              type="button"
              className={`editor-clip-row ${draft?.id === c.id ? 'active' : ''}`}
              onClick={() => onSelectClip(c.id)}
            >
              <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', width: '100%' }}>
                <span style={{ fontWeight: 500, fontSize: 12.5, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' }}>
                  {c.title}
                </span>
                <span className="mono" style={{ fontSize: 11, color: 'var(--accent)' }}>{c.highlightScore}</span>
              </div>
              <div className="mono" style={{ fontSize: 11, color: 'var(--text-secondary)' }}>
                {formatTime(c.startTime)} – {formatTime(c.endTime)} ({c.duration.toFixed(1)}s)
              </div>
            </button>
          ))}
          {clips.length === 0 && (
            <div style={{ fontSize: 12, color: 'var(--text-secondary)', padding: 10 }}>
              No clips yet. Click "+ New" to create a manual clip at the playhead.
            </div>
          )}
        </div>
      </div>

      {/* Center Video Preview Stage */}
      <div className="editor-viewport">
        {error && (
          <div className="notice-bar error" style={{ position: 'absolute', top: 10, left: 16, right: 16, zIndex: 10 }}>
            {error}
          </div>
        )}
        <div className="video-stage" ref={stageRef}>
          <video
            ref={videoRef}
            src={`/api/projects/${project.id}/video`}
            onPlay={() => setPlaying(true)}
            onPause={() => setPlaying(false)}
            onTimeUpdate={(e) => {
              const t = e.currentTarget.currentTime;
              setCurrentTime(t);
              if (loopClip && draft && !e.currentTarget.paused && t >= draft.endTime) {
                e.currentTarget.currentTime = draft.startTime;
              }
            }}
          />
          {overlay && (
            <div className="crop-overlay-mask">
              <div
                className="crop-box"
                style={{
                  left: overlay.left,
                  top: overlay.top,
                  width: overlay.width,
                  height: overlay.height
                }}
                onMouseDown={handleCropBoxDrag}
                title="Drag to set manual crop position"
              />
            </div>
          )}
        </div>

        <div className="transport-bar">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => draft && handleSeek(draft.startTime)}
              title="Jump to clip start"
            >
              <SkipBack size={13} />
            </button>
            <button type="button" className="btn btn-primary btn-sm" onClick={togglePlay}>
              {playing ? <Pause size={13} /> : <Play size={13} />}
              {playing ? 'Pause' : 'Play'}
            </button>
            <button
              type="button"
              className={`btn btn-sm ${loopClip ? 'btn-accent' : ''}`}
              onClick={() => setLoopClip((v) => !v)}
              title="Loop clip bounds during playback"
            >
              <Repeat size={13} /> Loop
            </button>
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)', marginLeft: 6 }}>
              {formatTime(currentTime)} / {formatTime(project.duration)}
            </span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 6 }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Speed:</span>
            {SPEEDS.map((sp) => (
              <button
                key={sp}
                type="button"
                className={`pill ${draft?.playbackSpeed === sp ? 'active' : ''}`}
                style={{ padding: '3px 7px', fontSize: 11.5 }}
                onClick={() => draft && persistPatch({ playbackSpeed: sp })}
              >
                {sp}x
              </button>
            ))}
          </div>
        </div>
      </div>

      {/* Bottom Interactive Waveform & Signal Timeline */}
      <div className="editor-timeline-dock">
        <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, fontSize: 11.5, color: 'var(--text-secondary)' }}>
            <span>Waveform +</span>
            <select
              className="select"
              style={{ padding: '2px 8px', fontSize: 11.5 }}
              value={overlayChannel}
              onChange={(e) => setOverlayChannel(e.target.value)}
            >
              <option value="highlightScore">Highlight Score</option>
              <option value="audioIntensity">Audio Energy</option>
              <option value="motionIntensity">Motion Flow</option>
              <option value="speechActivity">Speech Cadence</option>
            </select>
            <span className="mono" style={{ fontSize: 11, color: 'var(--text-muted)' }}>
              Space: Play · ←/→: Seek · [ / ]: Trim In/Out
            </span>
          </div>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            {savingMsg && <span style={{ fontSize: 11.5, color: 'var(--success)' }}>{savingMsg}</span>}
            <button
              type="button"
              className="btn btn-sm"
              onClick={() => setZoomTimeline((z) => !z)}
              disabled={!draft}
            >
              {zoomTimeline ? <ZoomOut size={13} /> : <ZoomIn size={13} />}
              {zoomTimeline ? 'Full Video' : 'Zoom to Clip'}
            </button>
          </div>
        </div>

        <WaveformTimeline
          duration={project.duration}
          currentTime={currentTime}
          waveformPeaks={waveformPeaks}
          analysisTimeline={project.analysisSummary?.timeline || []}
          sceneCuts={project.analysisSummary?.sceneCuts || []}
          silenceIntervals={project.analysisSummary?.silenceIntervals || []}
          activeClip={draft}
          zoomToClip={zoomTimeline}
          overlayChannel={overlayChannel}
          onSeek={handleSeek}
          onChangeClipBounds={handleTimelineClipChange}
        />
      </div>

      {/* Right Inspector */}
      <div className="editor-inspector">
        {draft ? (
          <>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <strong style={{ fontSize: 14 }}>Clip Inspector</strong>
              <span className="badge badge-accent mono">Score {draft.highlightScore}</span>
            </div>

            <div className="form-field">
              <label className="form-label">Title</label>
              <input
                type="text"
                className="input"
                value={draft.title}
                onChange={(e) => setDraft({ ...draft, title: e.target.value })}
                onBlur={() => persistPatch({ title: draft.title })}
              />
            </div>

            <div className="grid-2" style={{ gap: 10 }}>
              <div className="form-field">
                <label className="form-label">Start (sec)</label>
                <input
                  type="number"
                  step="0.1"
                  min="0"
                  max={Math.max(0, draft.endTime - 0.5)}
                  className="input mono"
                  value={draft.startTime}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setDraft({ ...draft, startTime: v, duration: Number((draft.endTime - v).toFixed(2)) });
                  }}
                  onBlur={() => persistPatch({ startTime: draft.startTime })}
                />
              </div>
              <div className="form-field">
                <label className="form-label">End (sec)</label>
                <input
                  type="number"
                  step="0.1"
                  min={draft.startTime + 0.5}
                  max={project.duration}
                  className="input mono"
                  value={draft.endTime}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    setDraft({ ...draft, endTime: v, duration: Number((v - draft.startTime).toFixed(2)) });
                  }}
                  onBlur={() => persistPatch({ endTime: draft.endTime })}
                />
              </div>
            </div>

            <div className="form-field">
              <label className="form-label">
                <span>Clip Duration Snap</span>
                <span className="mono">{draft.duration.toFixed(1)}s</span>
              </label>
              <div className="pill-group">
                {[15, 30, 45, 60, 90].map((sec) => (
                  <button
                    key={sec}
                    type="button"
                    className={`pill ${Math.abs(draft.duration - sec) < 0.6 ? 'active' : ''}`}
                    style={{ padding: '4px 8px', fontSize: 11.5 }}
                    onClick={() => {
                      const nextEnd = Math.min(project.duration, draft.startTime + sec);
                      persistPatch({ startTime: draft.startTime, endTime: nextEnd });
                    }}
                  >
                    {sec}s
                  </button>
                ))}
              </div>
            </div>

            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14 }}>
              <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginBottom: 10, fontWeight: 500 }}>
                <Crosshair size={14} /> Framing & Smart Crop
              </div>

              <div className="form-field" style={{ marginBottom: 10 }}>
                <label className="form-label">Preview & Default Aspect Ratio</label>
                <select
                  className="select"
                  value={draft.aspectRatio}
                  onChange={(e) => persistPatch({ aspectRatio: e.target.value })}
                >
                  <option value="9:16">9:16 Vertical</option>
                  <option value="1:1">1:1 Square</option>
                  <option value="16:9">16:9 Landscape</option>
                  <option value="original">Original</option>
                </select>
              </div>

              <div className="form-field" style={{ marginBottom: 10 }}>
                <label className="form-label">Crop Tracking Mode</label>
                <select
                  className="select"
                  value={draft.cropMode}
                  onChange={(e) => persistPatch({ cropMode: e.target.value })}
                >
                  <option value="auto">Auto Subject Tracking (OpenCV)</option>
                  <option value="center">Center Crop Fallback</option>
                  <option value="manual">Manual Position (Drag Preview)</option>
                </select>
              </div>

              {draft.cropMode === 'manual' && (
                <div style={{ display: 'flex', flexDirection: 'column', gap: 8, marginBottom: 10 }}>
                  <div className="form-field">
                    <label className="form-label">
                      <span>Horizontal Offset X</span>
                      <span className="mono">{Math.round(draft.manualCropX * 100)}%</span>
                    </label>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      value={draft.manualCropX}
                      onChange={(e) => setDraft({ ...draft, manualCropX: Number(e.target.value) })}
                      onMouseUp={() => persistPatch({ manualCropX: draft.manualCropX })}
                    />
                  </div>
                  <div className="form-field">
                    <label className="form-label">
                      <span>Vertical Offset Y</span>
                      <span className="mono">{Math.round(draft.manualCropY * 100)}%</span>
                    </label>
                    <input
                      type="range"
                      min="0"
                      max="1"
                      step="0.01"
                      value={draft.manualCropY}
                      onChange={(e) => setDraft({ ...draft, manualCropY: Number(e.target.value) })}
                      onMouseUp={() => persistPatch({ manualCropY: draft.manualCropY })}
                    />
                  </div>
                </div>
              )}

              <div className="form-field" style={{ marginBottom: 10 }}>
                <label className="form-label">
                  <span>Edge Margin Guard</span>
                  <span className="mono">{Math.round((draft.cropMargin || 0.08) * 100)}%</span>
                </label>
                <input
                  type="range"
                  min="0"
                  max="0.25"
                  step="0.01"
                  value={draft.cropMargin || 0.08}
                  onChange={(e) => setDraft({ ...draft, cropMargin: Number(e.target.value) })}
                  onMouseUp={() => persistPatch({ cropMargin: draft.cropMargin })}
                />
              </div>

              <button
                type="button"
                className="btn btn-sm"
                style={{ width: '100%' }}
                onClick={handleRetrack}
                disabled={retracking}
              >
                <RefreshCw size={13} /> {retracking ? 'Tracking Subject...' : 'Re-run OpenCV Subject Track'}
              </button>
              <div style={{ fontSize: 11.5, color: 'var(--text-secondary)', marginTop: 6 }}>
                Keyframes tracked: <span className="mono">{draft.cropKeyframes?.length || 0}</span>
              </div>
            </div>

            <div style={{ marginTop: 'auto', display: 'flex', flexDirection: 'column', gap: 8, borderTop: '1px solid var(--border)', paddingTop: 14 }}>
              <button type="button" className="btn btn-primary" onClick={() => setShowExportModal(true)}>
                <Download size={14} /> Export This Clip
              </button>
              <button type="button" className="btn btn-danger" onClick={handleDeleteCurrent}>
                <Trash2 size={14} /> Delete Clip
              </button>
            </div>
          </>
        ) : (
          <div style={{ color: 'var(--text-secondary)', fontSize: 13 }}>
            Select a clip from the left rail or click "+ New" to create one.
          </div>
        )}
      </div>

      <ExportModal
        isOpen={showExportModal}
        onClose={() => setShowExportModal(false)}
        project={project}
        clips={draft ? [draft] : []}
        settings={settings}
        capabilities={capabilities}
        activeJob={activeJob}
        recentExports={exportsList}
      />
    </div>
  );
}
