import React, { useEffect, useState } from 'react';
import { Check, Download, HardDrive, Mic, Save, Trash2 } from 'lucide-react';
import LinkAuthPanel from '../components/LinkAuthPanel.jsx';
import { api } from '../services/api.js';
import { formatBytes } from '../utils/format.js';

export default function SettingsPage({ systemInfo, onRefreshSystem, onSettingsUpdated }) {
  const [form, setForm] = useState(null);
  const [saving, setSaving] = useState(false);
  const [savedNotice, setSavedNotice] = useState(false);
  const [cleaning, setCleaning] = useState(false);
  const [cleanMsg, setCleanMsg] = useState('');
  const [downloadingModel, setDownloadingModel] = useState(false);
  const [modelMsg, setModelMsg] = useState('');
  const [error, setError] = useState('');

  useEffect(() => {
    api.getSettings()
      .then((res) => setForm(res.settings))
      .catch((err) => setError(err.message));
  }, []);

  if (!form) {
    return <div style={{ color: 'var(--text-secondary)' }}>Loading settings...</div>;
  }

  const weights = form.weights || {};
  const weightSum = Object.values(weights).reduce((s, v) => s + Number(v || 0), 0) || 1;
  const pct = (v) => `${Math.round((Number(v || 0) / weightSum) * 100)}%`;

  const updateWeight = (key, val) => {
    setForm((prev) => ({
      ...prev,
      weights: { ...prev.weights, [key]: Number(val) }
    }));
  };

  const handleSave = async (e) => {
    e.preventDefault();
    setSaving(true);
    setError('');
    try {
      const res = await api.saveSettings(form);
      setForm(res.settings);
      setSavedNotice(true);
      setTimeout(() => setSavedNotice(false), 2000);
      if (onSettingsUpdated) onSettingsUpdated(res.settings);
      if (onRefreshSystem) onRefreshSystem();
    } catch (err) {
      setError(err.message);
    } finally {
      setSaving(false);
    }
  };

  const handleCleanup = async () => {
    setCleaning(true);
    setCleanMsg('');
    try {
      const res = await api.cleanupTemp();
      setCleanMsg(`Cleaned ${res.cleanedEntries} temporary folder(s).`);
      if (onRefreshSystem) onRefreshSystem();
    } catch (err) {
      setError(err.message);
    } finally {
      setCleaning(false);
    }
  };

  const handleDownloadModel = async () => {
    setDownloadingModel(true);
    setModelMsg('');
    setError('');
    try {
      await api.downloadWhisperModel(form.whisperModelName || 'ggml-tiny.en.bin');
      setModelMsg('Local GGML Whisper model installed and enabled.');
      if (onRefreshSystem) onRefreshSystem();
    } catch (err) {
      setError(err.message);
    } finally {
      setDownloadingModel(false);
    }
  };

  const caps = systemInfo?.capabilities || {};
  const speech = systemInfo?.speechEngine || {};

  return (
    <form onSubmit={handleSave} style={{ maxWidth: 880, display: 'flex', flexDirection: 'column', gap: 18 }}>
      <div className="page-header" style={{ marginBottom: 4 }}>
        <div>
          <h1 className="page-title">Settings</h1>
          <p className="page-subtitle">Local detection weights, FFmpeg encoding defaults, and resource controls.</p>
        </div>
        <button type="submit" className="btn btn-primary" disabled={saving}>
          {savedNotice ? <Check size={14} /> : <Save size={14} />}
          {savedNotice ? 'Saved' : saving ? 'Saving...' : 'Save Settings'}
        </button>
      </div>

      {error && <div className="notice-bar error">{error}</div>}

      <div className="panel">
        <div className="panel-header"><strong>Automatic Clipping & Sensitivity</strong></div>
        <div className="panel-body grid-3">
          <div className="form-field">
            <label className="form-label">Default Clip Duration (sec)</label>
            <select
              className="select"
              value={form.defaultClipDuration}
              onChange={(e) => setForm({ ...form, defaultClipDuration: Number(e.target.value) })}
            >
              {[15, 30, 45, 60, 90].map((d) => <option key={d} value={d}>{d} seconds</option>)}
            </select>
          </div>
          <div className="form-field">
            <label className="form-label">Pre-roll / Post-roll (sec)</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="number" step="0.5" min="0" max="15" className="input mono" style={{ width: '50%' }}
                value={form.preRollSeconds}
                onChange={(e) => setForm({ ...form, preRollSeconds: Number(e.target.value) })}
              />
              <input
                type="number" step="0.5" min="0" max="15" className="input mono" style={{ width: '50%' }}
                value={form.postRollSeconds}
                onChange={(e) => setForm({ ...form, postRollSeconds: Number(e.target.value) })}
              />
            </div>
          </div>
          <div className="form-field">
            <label className="form-label">Min Spacing / Max Clips</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="number" min="3" max="120" className="input mono" style={{ width: '50%' }}
                value={form.minClipSpacingSeconds}
                onChange={(e) => setForm({ ...form, minClipSpacingSeconds: Number(e.target.value) })}
              />
              <input
                type="number" min="1" max="30" className="input mono" style={{ width: '50%' }}
                value={form.maxClipsPerVideo}
                onChange={(e) => setForm({ ...form, maxClipsPerVideo: Number(e.target.value) })}
              />
            </div>
          </div>
          <div className="form-field">
            <label className="form-label">
              <span>Highlight Sensitivity</span>
              <span className="mono">{Math.round(form.highlightSensitivity * 100)}%</span>
            </label>
            <input
              type="range" min="0.1" max="1.0" step="0.05"
              value={form.highlightSensitivity}
              onChange={(e) => setForm({ ...form, highlightSensitivity: Number(e.target.value) })}
            />
          </div>
          <div className="form-field">
            <label className="form-label">Silence Floor (dB) / Min Pause (s)</label>
            <div style={{ display: 'flex', gap: 8 }}>
              <input
                type="number" min="-60" max="-15" className="input mono" style={{ width: '50%' }}
                value={form.silenceThresholdDb}
                onChange={(e) => setForm({ ...form, silenceThresholdDb: Number(e.target.value) })}
              />
              <input
                type="number" step="0.2" min="0.3" max="5" className="input mono" style={{ width: '50%' }}
                value={form.minSilenceSeconds}
                onChange={(e) => setForm({ ...form, minSilenceSeconds: Number(e.target.value) })}
              />
            </div>
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <strong>Signal Scoring Weights</strong>
          <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Auto-normalized to 100% during scoring</span>
        </div>
        <div className="panel-body grid-2">
          {[
            { key: 'audioIntensity', label: 'Audio Intensity (Loudness / Peaks)' },
            { key: 'motionIntensity', label: 'Motion Intensity (OpenCV Optical Flow)' },
            { key: 'sceneChanges', label: 'Scene Changes (HSV Histogram & Cuts)' },
            { key: 'speechActivity', label: 'Speech Activity (300–3400Hz Cadence)' },
            { key: 'audioVariation', label: 'Audio Variation (Sudden Intensity Jumps)' }
          ].map((w) => (
            <div key={w.key} className="form-field">
              <label className="form-label">
                <span>{w.label}</span>
                <span className="mono">{pct(weights[w.key])}</span>
              </label>
              <input
                type="range" min="0" max="1" step="0.05"
                value={weights[w.key] ?? 0}
                onChange={(e) => updateWeight(w.key, e.target.value)}
              />
            </div>
          ))}
        </div>
      </div>

      <div className="panel">
        <div className="panel-header"><strong>Export & Performance Defaults</strong></div>
        <div className="panel-body grid-3">
          <div className="form-field">
            <label className="form-label">Default Aspect Ratio</label>
            <select className="select" value={form.defaultExportAspectRatio} onChange={(e) => setForm({ ...form, defaultExportAspectRatio: e.target.value })}>
              <option value="9:16">9:16 Vertical</option>
              <option value="16:9">16:9 Landscape</option>
              <option value="1:1">1:1 Square</option>
              <option value="original">Original</option>
            </select>
          </div>
          <div className="form-field">
            <label className="form-label">Default Resolution</label>
            <select className="select" value={form.defaultExportResolution} onChange={(e) => setForm({ ...form, defaultExportResolution: e.target.value })}>
              <option value="1080p">1080p</option>
              <option value="720p">720p</option>
              <option value="480p">480p</option>
              <option value="original">Original</option>
            </select>
          </div>
          <div className="form-field">
            <label className="form-label">Default Format</label>
            <select className="select" value={form.defaultExportFormat} onChange={(e) => setForm({ ...form, defaultExportFormat: e.target.value })}>
              <option value="mp4">MP4 (H.264 / AAC)</option>
              <option value="webm" disabled={caps.webmSupported === false}>WebM (VP9 / Opus)</option>
            </select>
          </div>
          <div className="form-field">
            <label className="form-label">OpenCV Sample Rate</label>
            <select className="select" value={form.frameSampleRateFps} onChange={(e) => setForm({ ...form, frameSampleRateFps: Number(e.target.value) })}>
              <option value={1}>1 fps</option>
              <option value={2}>2 fps</option>
              <option value={3}>3 fps</option>
              <option value={5}>5 fps</option>
            </select>
          </div>
          <div className="form-field">
            <label className="form-label">
              <span>Worker Threads</span>
              <span className="mono">{form.processingThreads} / {systemInfo?.cpuCores || 8}</span>
            </label>
            <input
              type="range" min="1" max={Math.max(2, systemInfo?.cpuCores || 8)} step="1"
              value={form.processingThreads}
              onChange={(e) => setForm({ ...form, processingThreads: Number(e.target.value) })}
            />
          </div>
          <div className="form-field">
            <label className="form-label">Hardware Acceleration</label>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, paddingTop: 6, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={Boolean(form.hardwareAcceleration)}
                onChange={(e) => setForm({ ...form, hardwareAcceleration: e.target.checked })}
              />
              <span>{caps.hwEncoders?.length ? `Use (${caps.hwEncoders.join(', ')})` : 'Software libx264 fallback'}</span>
            </label>
          </div>

          <div className="form-field" style={{ gridColumn: '1 / 3' }}>
            <label className="form-label">Default Export Output Folder</label>
            <input
              type="text"
              className="input mono"
              value={form.defaultOutputDir}
              onChange={(e) => setForm({ ...form, defaultOutputDir: e.target.value })}
            />
          </div>

          <div className="form-field">
            <label className="form-label">Temp Cleanup</label>
            <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 8 }}>
              <label style={{ display: 'flex', alignItems: 'center', gap: 6, cursor: 'pointer' }}>
                <input
                  type="checkbox"
                  checked={Boolean(form.autoCleanupTemp)}
                  onChange={(e) => setForm({ ...form, autoCleanupTemp: e.target.checked })}
                />
                <span>Auto-clean</span>
              </label>
              <button type="button" className="btn btn-sm" onClick={handleCleanup} disabled={cleaning}>
                <Trash2 size={12} /> {cleaning ? 'Cleaning...' : 'Clean Now'}
              </button>
            </div>
            {cleanMsg && <span style={{ fontSize: 11.5, color: 'var(--success)' }}>{cleanMsg}</span>}
          </div>
        </div>
      </div>

      <div className="panel">
        <div className="panel-header">
          <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
            <Mic size={15} />
            <strong>Optional Local Speech Recognition (Offline Whisper.cpp)</strong>
          </div>
          <span className={`badge ${speech.readyForLocalTranscription ? 'badge-ok' : ''}`}>
            {speech.readyForLocalTranscription ? 'Active (Local Model Ready)' : 'Optional / Disabled'}
          </span>
        </div>
        <div className="panel-body" style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
          <div style={{ fontSize: 12.5, color: 'var(--text-secondary)' }}>
            Works 100% without Whisper using acoustic speech-band VAD. If you enable local Whisper and place or download an open-source GGML model into <code className="mono">{speech.modelsDir}</code>, sentence boundaries are used to prevent mid-word cuts.
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 16, flexWrap: 'wrap' }}>
            <label style={{ display: 'flex', alignItems: 'center', gap: 8, cursor: 'pointer' }}>
              <input
                type="checkbox"
                checked={Boolean(form.enableLocalSpeech)}
                onChange={(e) => setForm({ ...form, enableLocalSpeech: e.target.checked })}
              />
              <span>Enable local Whisper boundary detection (FFmpeg whisper filter: {speech.localWhisperSupportedByFfmpeg ? 'Supported' : 'Unavailable'})</span>
            </label>

            <select
              className="select mono"
              value={form.whisperModelName}
              onChange={(e) => setForm({ ...form, whisperModelName: e.target.value })}
            >
              <option value="ggml-tiny.en.bin">ggml-tiny.en.bin (~75 MB)</option>
              <option value="ggml-base.en.bin">ggml-base.en.bin (~142 MB)</option>
              <option value="ggml-tiny.bin">ggml-tiny.bin (Multilingual)</option>
            </select>

            <button
              type="button"
              className="btn btn-sm"
              onClick={handleDownloadModel}
              disabled={downloadingModel || !speech.localWhisperSupportedByFfmpeg}
            >
              <Download size={13} />
              {downloadingModel ? 'Downloading Model...' : speech.selectedModelInstalled ? 'Re-download Model' : 'Download Local Model'}
            </button>
          </div>
          {modelMsg && <span style={{ fontSize: 12, color: 'var(--success)' }}>{modelMsg}</span>}
        </div>
      </div>

      <LinkAuthPanel
        ytdlpAuth={systemInfo?.ytdlpAuth}
        onAuthUpdated={(nextAuth, nextSettings) => {
          if (nextSettings) setForm((prev) => ({ ...prev, ...nextSettings }));
          if (onRefreshSystem) onRefreshSystem();
        }}
      />

      <div className="notice-bar">
        <HardDrive size={15} />
        <span className="mono" style={{ fontSize: 12 }}>
          Storage Free Space: {systemInfo?.availableDiskBytes ? formatBytes(systemInfo.availableDiskBytes) : 'Unknown'} · FFmpeg: {caps.ffmpegOk ? 'OK' : 'Missing'} · OpenCV: {caps.opencvVersion || 'Missing'}
        </span>
      </div>
    </form>
  );
}
