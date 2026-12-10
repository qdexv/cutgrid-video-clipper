import React, { useRef, useState } from 'react';
import { AlertTriangle, FileVideo, Link2, Play, UploadCloud } from 'lucide-react';
import LinkAuthPanel from '../components/LinkAuthPanel.jsx';
import { api } from '../services/api.js';
import { formatBytes, formatTime } from '../utils/format.js';

const ALLOWED_EXTS = ['.mp4', '.mov', '.mkv', '.avi', '.webm', '.m4v', '.mts', '.ts', '.flv', '.wmv'];
const DURATION_PRESETS = [15, 30, 45, 60, 90];

export default function ImportPage({
  activeProject = null,
  settings = {},
  ytdlpAuth = {},
  onAuthUpdated,
  onProjectImported,
  onUrlImportStarted,
  onAnalysisStarted
}) {
  const fileInputRef = useRef(null);
  const [importMode, setImportMode] = useState('link');
  const [videoUrl, setVideoUrl] = useState('');
  const [autoAnalyzeUrl, setAutoAnalyzeUrl] = useState(true);
  const [submittingUrl, setSubmittingUrl] = useState(false);

  const [dragging, setDragging] = useState(false);
  const [projectName, setProjectName] = useState('');
  const [uploading, setUploading] = useState(false);
  const [uploadPct, setUploadPct] = useState(0);
  const [uploadBytes, setUploadBytes] = useState({ loaded: 0, total: 0 });
  const [error, setError] = useState('');

  const [clipDuration, setClipDuration] = useState(settings.defaultClipDuration || 30);
  const [customDuration, setCustomDuration] = useState(String(settings.defaultClipDuration || 30));
  const [sensitivity, setSensitivity] = useState(settings.highlightSensitivity || 0.52);
  const [minSpacing, setMinSpacing] = useState(settings.minClipSpacingSeconds || 15);
  const [preRoll, setPreRoll] = useState(settings.preRollSeconds ?? 2);
  const [postRoll, setPostRoll] = useState(settings.postRollSeconds ?? 2);
  const [sampleFps, setSampleFps] = useState(settings.frameSampleRateFps || 2);
  const [audioTrackIdx, setAudioTrackIdx] = useState(activeProject?.selectedAudioStream || 0);
  const [starting, setStarting] = useState(false);

  const buildAnalysisParams = () => ({
    defaultClipDuration: Number(clipDuration) || 30,
    highlightSensitivity: Number(sensitivity),
    minClipSpacingSeconds: Number(minSpacing),
    preRollSeconds: Number(preRoll),
    postRollSeconds: Number(postRoll),
    frameSampleRateFps: Number(sampleFps)
  });

  const handleImportUrl = async (e) => {
    e.preventDefault();
    setError('');
    const trimmed = videoUrl.trim();
    if (!trimmed) {
      setError('Paste a video URL (YouTube, Vimeo, or direct .mp4/.webm/.mov link).');
      return;
    }
    setSubmittingUrl(true);
    try {
      const res = await api.importVideoFromUrl({
        url: trimmed,
        name: projectName.trim() || undefined,
        autoAnalyze: autoAnalyzeUrl,
        ...buildAnalysisParams()
      });
      if (onUrlImportStarted) onUrlImportStarted(res.project, res.job);
    } catch (err) {
      setError(err.message || 'Could not start link import.');
    } finally {
      setSubmittingUrl(false);
    }
  };

  const validateFile = (file) => {
    if (!file) return 'No file selected.';
    const idx = file.name.lastIndexOf('.');
    const ext = idx >= 0 ? file.name.slice(idx).toLowerCase() : '';
    if (!ALLOWED_EXTS.includes(ext)) {
      return `Unsupported format "${ext || 'unknown'}". Allowed: ${ALLOWED_EXTS.join(', ')}`;
    }
    if (file.size <= 1024) {
      return 'File appears empty or invalid.';
    }
    return null;
  };

  const handleFileSelected = async (file) => {
    setError('');
    const errMsg = validateFile(file);
    if (errMsg) {
      setError(errMsg);
      return;
    }

    setUploading(true);
    setUploadPct(0);
    try {
      const { project } = await api.uploadVideoWithProgress(
        file,
        projectName.trim() || file.name.replace(/\.[^.]+$/, ''),
        (pct, loaded, total) => {
          setUploadPct(pct);
          setUploadBytes({ loaded, total });
        }
      );
      setAudioTrackIdx(project.selectedAudioStream || 0);
      if (onProjectImported) onProjectImported(project);
    } catch (err) {
      setError(err.message || 'Video import failed.');
    } finally {
      setUploading(false);
    }
  };

  const handleRunAnalysis = async () => {
    if (!activeProject) return;
    setError('');
    setStarting(true);
    try {
      const res = await api.startAnalysis(activeProject.id, {
        defaultClipDuration: Number(clipDuration) || 30,
        highlightSensitivity: Number(sensitivity),
        minClipSpacingSeconds: Number(minSpacing),
        preRollSeconds: Number(preRoll),
        postRollSeconds: Number(postRoll),
        frameSampleRateFps: Number(sampleFps),
        selectedAudioStream: Number(audioTrackIdx)
      });
      if (onAnalysisStarted) onAnalysisStarted(res.job);
    } catch (err) {
      setError(err.message || 'Could not start analysis.');
    } finally {
      setStarting(false);
    }
  };

  return (
    <div style={{ maxWidth: 920 }}>
      <div className="page-header">
        <div>
          <h1 className="page-title">Import Video</h1>
          <p className="page-subtitle">
            Drop a long local video to inspect streams with FFprobe and configure signal-based highlight detection.
          </p>
        </div>
      </div>

      {error && <div className="notice-bar error" style={{ marginBottom: 16 }}><AlertTriangle size={15} /> {error}</div>}

      <div className="panel" style={{ marginBottom: 20 }}>
        <div className="panel-header" style={{ padding: '10px 18px' }}>
          <div className="pill-group">
            <button
              type="button"
              className={`pill ${importMode === 'link' ? 'active' : ''}`}
              onClick={() => setImportMode('link')}
            >
              <Link2 size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              From Video Link (URL)
            </button>
            <button
              type="button"
              className={`pill ${importMode === 'file' ? 'active' : ''}`}
              onClick={() => setImportMode('file')}
            >
              <UploadCloud size={13} style={{ verticalAlign: 'middle', marginRight: 5 }} />
              Upload Local File
            </button>
          </div>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
            {importMode === 'link' ? 'YouTube, Vimeo, Twitch & direct MP4/WebM links via local yt-dlp' : 'Drag & drop local video file'}
          </span>
        </div>

        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
          <div className="form-field" style={{ maxWidth: 420 }}>
            <label className="form-label">Project Name (optional)</label>
            <input
              type="text"
              className="input"
              value={projectName}
              onChange={(e) => setProjectName(e.target.value)}
              placeholder={importMode === 'link' ? 'Defaults to video title from link' : 'Defaults to imported filename'}
              disabled={uploading || submittingUrl}
            />
          </div>

          {importMode === 'link' ? (
            <form onSubmit={handleImportUrl} style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              <div className="form-field">
                <label className="form-label">Video URL</label>
                <div style={{ display: 'flex', gap: 10 }}>
                  <input
                    type="url"
                    className="input mono"
                    style={{ flex: 1 }}
                    placeholder="https://www.youtube.com/watch?v=... or https://.../video.mp4"
                    value={videoUrl}
                    onChange={(e) => setVideoUrl(e.target.value)}
                    disabled={submittingUrl}
                    required
                  />
                  <button type="submit" className="btn btn-primary" disabled={submittingUrl}>
                    <Link2 size={14} />
                    {submittingUrl ? 'Starting...' : (autoAnalyzeUrl ? 'Download & Clip' : 'Download Link')}
                  </button>
                </div>
              </div>

              <label style={{ display: 'flex', alignItems: 'center', gap: 8, fontSize: 12.5, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={autoAnalyzeUrl}
                  onChange={(e) => setAutoAnalyzeUrl(e.target.checked)}
                />
                <span>Automatically run highlight detection and generate clips right after downloading</span>
              </label>

              <LinkAuthPanel ytdlpAuth={ytdlpAuth} onAuthUpdated={onAuthUpdated} compact />

              {autoAnalyzeUrl && (
                <div style={{ borderTop: '1px solid var(--border)', paddingTop: 14, display: 'flex', flexDirection: 'column', gap: 12 }}>
                  <div className="form-field">
                    <label className="form-label">Target Clip Duration</label>
                    <div className="pill-group" style={{ alignItems: 'center' }}>
                      {DURATION_PRESETS.map((sec) => (
                        <button
                          key={sec}
                          type="button"
                          className={`pill ${Number(clipDuration) === sec ? 'active' : ''}`}
                          onClick={() => {
                            setClipDuration(sec);
                            setCustomDuration(String(sec));
                          }}
                        >
                          {sec}s
                        </button>
                      ))}
                      <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 6 }}>
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Custom:</span>
                        <input
                          type="number"
                          min="4"
                          max="300"
                          className="input mono"
                          style={{ width: 74, padding: '4px 8px' }}
                          value={customDuration}
                          onChange={(e) => {
                            setCustomDuration(e.target.value);
                            const num = Number(e.target.value);
                            if (num >= 4 && num <= 300) setClipDuration(num);
                          }}
                        />
                        <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>sec</span>
                      </div>
                    </div>
                  </div>
                </div>
              )}
            </form>
          ) : (
            <>
              <div
                className={`dropzone ${dragging ? 'dragging' : ''}`}
                onClick={() => !uploading && fileInputRef.current?.click()}
                onDragOver={(e) => { e.preventDefault(); setDragging(true); }}
                onDragLeave={() => setDragging(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragging(false);
                  if (!uploading && e.dataTransfer.files?.[0]) {
                    handleFileSelected(e.dataTransfer.files[0]);
                  }
                }}
              >
                <input
                  ref={fileInputRef}
                  type="file"
                  accept={ALLOWED_EXTS.join(',')}
                  style={{ display: 'none' }}
                  onChange={(e) => {
                    if (e.target.files?.[0]) handleFileSelected(e.target.files[0]);
                    e.target.value = '';
                  }}
                />
                <UploadCloud size={30} style={{ marginBottom: 10, color: 'var(--text-secondary)' }} />
                <div style={{ fontSize: 15, fontWeight: 500, marginBottom: 4 }}>
                  {uploading ? 'Importing video to local workspace...' : 'Drop video file here or click to browse'}
                </div>
                <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
                  MP4, MOV, MKV, WebM, AVI, M4V, TS · Processed 100% locally on this machine
                </div>
              </div>

              {uploading && (
                <div>
                  <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: 12, marginBottom: 6 }}>
                    <span>Transferring & probing media streams...</span>
                    <span className="mono">{formatBytes(uploadBytes.loaded)} / {formatBytes(uploadBytes.total)} ({Math.round(uploadPct)}%)</span>
                  </div>
                  <div className="progress-track">
                    <div className="progress-fill" style={{ width: `${uploadPct}%` }} />
                  </div>
                </div>
              )}
            </>
          )}
        </div>
      </div>

      {activeProject && activeProject.status !== 'downloading' && activeProject.duration > 0 && (
        <div className="panel">
          <div className="panel-header">
            <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
              <FileVideo size={16} />
              <strong>{activeProject.name}</strong>
              <span className="badge badge-ok">Validated</span>
            </div>
            <span className="mono" style={{ fontSize: 12, color: 'var(--text-secondary)' }}>
              {activeProject.originalFilename}
            </span>
          </div>

          <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 18 }}>
            <div className="grid-3">
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>Resolution & Aspect</div>
                <div className="mono" style={{ fontSize: 14, marginTop: 2 }}>
                  {activeProject.width} × {activeProject.height}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>Duration & Frame Rate</div>
                <div className="mono" style={{ fontSize: 14, marginTop: 2 }}>
                  {formatTime(activeProject.duration, false)} · {activeProject.fps} fps {activeProject.isVfr ? '(VFR)' : ''}
                </div>
              </div>
              <div>
                <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>Codec & File Size</div>
                <div className="mono" style={{ fontSize: 14, marginTop: 2 }}>
                  {activeProject.codec} · {formatBytes(activeProject.fileSize)}
                </div>
              </div>
            </div>

            {!activeProject.hasAudio ? (
              <div className="notice-bar">
                <AlertTriangle size={15} color="var(--accent)" />
                This video has no audio track. Highlight scoring will automatically re-normalize across OpenCV motion and scene-change signals.
              </div>
            ) : (
              <div className="form-field" style={{ maxWidth: 380 }}>
                <label className="form-label">Audio Track for Analysis ({activeProject.audioTracks?.length || 1} detected)</label>
                <select
                  className="select"
                  value={audioTrackIdx}
                  onChange={(e) => setAudioTrackIdx(Number(e.target.value))}
                >
                  {(activeProject.audioTracks || []).map((t) => (
                    <option key={t.audioIndex} value={t.audioIndex}>
                      Track {t.audioIndex + 1}: {t.title} ({t.language}, {t.codec}, {t.channels}ch)
                    </option>
                  ))}
                </select>
              </div>
            )}

            <div style={{ borderTop: '1px solid var(--border)', paddingTop: 16 }}>
              <div style={{ fontWeight: 500, marginBottom: 12 }}>Clip Extraction & Detection Parameters</div>

              <div className="form-field" style={{ marginBottom: 14 }}>
                <label className="form-label">Target Clip Duration</label>
                <div className="pill-group" style={{ alignItems: 'center' }}>
                  {DURATION_PRESETS.map((sec) => (
                    <button
                      key={sec}
                      type="button"
                      className={`pill ${Number(clipDuration) === sec ? 'active' : ''}`}
                      onClick={() => {
                        setClipDuration(sec);
                        setCustomDuration(String(sec));
                      }}
                    >
                      {sec}s
                    </button>
                  ))}
                  <div style={{ display: 'flex', alignItems: 'center', gap: 6, marginLeft: 6 }}>
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Custom:</span>
                    <input
                      type="number"
                      min="4"
                      max="300"
                      className="input mono"
                      style={{ width: 74, padding: '4px 8px' }}
                      value={customDuration}
                      onChange={(e) => {
                        setCustomDuration(e.target.value);
                        const num = Number(e.target.value);
                        if (num >= 4 && num <= 300) setClipDuration(num);
                      }}
                    />
                    <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>sec</span>
                  </div>
                </div>
              </div>

              <div className="grid-3">
                <div className="form-field">
                  <label className="form-label">
                    <span>Highlight Sensitivity</span>
                    <span className="mono">{Math.round(sensitivity * 100)}%</span>
                  </label>
                  <input
                    type="range"
                    min="0.1"
                    max="1.0"
                    step="0.05"
                    value={sensitivity}
                    onChange={(e) => setSensitivity(Number(e.target.value))}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label">
                    <span>Min Spacing Between Clips</span>
                    <span className="mono">{minSpacing}s</span>
                  </label>
                  <input
                    type="range"
                    min="4"
                    max="90"
                    step="1"
                    value={minSpacing}
                    onChange={(e) => setMinSpacing(Number(e.target.value))}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label">
                    <span>OpenCV Sample Rate</span>
                    <span className="mono">{sampleFps} fps</span>
                  </label>
                  <select className="select" value={sampleFps} onChange={(e) => setSampleFps(Number(e.target.value))}>
                    <option value={1}>1 fps (Fastest)</option>
                    <option value={2}>2 fps (Balanced)</option>
                    <option value={3}>3 fps (Detailed)</option>
                    <option value={5}>5 fps (High precision)</option>
                  </select>
                </div>
                <div className="form-field">
                  <label className="form-label">Pre-roll Buffer (sec)</label>
                  <input
                    type="number"
                    min="0"
                    max="15"
                    step="0.5"
                    className="input mono"
                    value={preRoll}
                    onChange={(e) => setPreRoll(Number(e.target.value))}
                  />
                </div>
                <div className="form-field">
                  <label className="form-label">Post-roll Buffer (sec)</label>
                  <input
                    type="number"
                    min="0"
                    max="15"
                    step="0.5"
                    className="input mono"
                    value={postRoll}
                    onChange={(e) => setPostRoll(Number(e.target.value))}
                  />
                </div>
              </div>
            </div>

            <div style={{ display: 'flex', justifyContent: 'flex-end', gap: 10 }}>
              <button
                type="button"
                className="btn btn-primary"
                onClick={handleRunAnalysis}
                disabled={starting}
              >
                <Play size={14} /> {starting ? 'Starting Analysis...' : 'Analyze Video & Generate Clips'}
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
