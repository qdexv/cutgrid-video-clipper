import React, { useRef, useState } from 'react';
import { CheckCircle2, KeyRound, Trash2, Upload } from 'lucide-react';
import { api } from '../services/api.js';

const BROWSER_OPTIONS = [
  { id: 'firefox', label: 'Firefox' },
  { id: 'chrome', label: 'Chrome' },
  { id: 'edge', label: 'Edge' },
  { id: 'brave', label: 'Brave' },
  { id: 'opera', label: 'Opera' },
  { id: 'vivaldi', label: 'Vivaldi' }
];

export default function LinkAuthPanel({ ytdlpAuth = {}, onAuthUpdated, compact = false }) {
  const fileRef = useRef(null);
  const [busy, setBusy] = useState(false);
  const [showPaste, setShowPaste] = useState(false);
  const [pasteText, setPasteText] = useState('');
  const [error, setError] = useState('');
  const [statusMsg, setStatusMsg] = useState('');

  const cookieSource = ytdlpAuth.cookieSource || 'none';
  const browser = ytdlpAuth.browser || 'firefox';
  const hasCookiesFile = Boolean(ytdlpAuth.hasCookiesFile);

  const handleModeChange = async (nextSource) => {
    setError('');
    setStatusMsg('');
    setBusy(true);
    try {
      const res = await api.saveSettings({ ytdlpCookieSource: nextSource });
      if (onAuthUpdated) onAuthUpdated(res.ytdlpAuth, res.settings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleBrowserChange = async (nextBrowser) => {
    setError('');
    setStatusMsg('');
    setBusy(true);
    try {
      const res = await api.saveSettings({
        ytdlpCookieSource: 'browser',
        ytdlpBrowser: nextBrowser
      });
      setStatusMsg(`Using ${nextBrowser} cookies`);
      if (onAuthUpdated) onAuthUpdated(res.ytdlpAuth, res.settings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleFileUpload = async (file) => {
    if (!file) return;
    setError('');
    setStatusMsg('');
    setBusy(true);
    try {
      const res = await api.uploadYtdlpCookies(file);
      setStatusMsg('Cookies saved and enabled');
      if (onAuthUpdated) onAuthUpdated(res.ytdlpAuth, res.settings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handlePasteSave = async () => {
    if (!pasteText.trim()) return;
    setError('');
    setStatusMsg('');
    setBusy(true);
    try {
      const res = await api.uploadYtdlpCookies(pasteText);
      setPasteText('');
      setShowPaste(false);
      setStatusMsg('Pasted cookies converted and enabled');
      if (onAuthUpdated) onAuthUpdated(res.ytdlpAuth, res.settings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  const handleClearCookies = async () => {
    setError('');
    setStatusMsg('');
    setBusy(true);
    try {
      const res = await api.clearYtdlpCookies();
      setStatusMsg('cookies.txt removed');
      if (onAuthUpdated) onAuthUpdated(res.ytdlpAuth, res.settings);
    } catch (err) {
      setError(err.message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div style={{
      border: '1px solid var(--border)',
      borderRadius: 6,
      background: 'var(--bg)',
      padding: compact ? '12px 14px' : '14px 16px',
      display: 'flex',
      flexDirection: 'column',
      gap: 10
    }}>
      <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 10, flexWrap: 'wrap' }}>
        <div style={{ display: 'flex', alignItems: 'center', gap: 7, fontSize: 12.5, fontWeight: 500 }}>
          <KeyRound size={14} color="var(--accent)" />
          <span>Link Authentication (YouTube Sign-In / Cookies)</span>
        </div>
        <span className={`badge ${cookieSource !== 'none' ? 'badge-ok' : ''}`}>
          {cookieSource === 'file' && hasCookiesFile ? 'Using cookies.txt' : cookieSource === 'browser' ? `Browser: ${browser}` : 'No cookies'}
        </span>
      </div>

      <div className="pill-group">
        <button
          type="button"
          className={`pill ${cookieSource === 'none' ? 'active' : ''}`}
          disabled={busy}
          onClick={() => handleModeChange('none')}
        >
          No Cookies
        </button>
        <button
          type="button"
          className={`pill ${cookieSource === 'file' ? 'active' : ''}`}
          disabled={busy}
          onClick={() => handleModeChange('file')}
        >
          Upload cookies.txt (Recommended)
        </button>
        <button
          type="button"
          className={`pill ${cookieSource === 'browser' ? 'active' : ''}`}
          disabled={busy}
          onClick={() => handleModeChange('browser')}
        >
          Read Browser Session
        </button>
      </div>

      {cookieSource === 'file' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
            <input
              ref={fileRef}
              type="file"
              accept=".txt,.json"
              style={{ display: 'none' }}
              onChange={(e) => {
                if (e.target.files?.[0]) handleFileUpload(e.target.files[0]);
                e.target.value = '';
              }}
            />
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => fileRef.current?.click()}>
              <Upload size={12} /> {hasCookiesFile ? 'Replace File (.txt / .json)' : 'Choose File (.txt / .json)'}
            </button>
            <button type="button" className="btn btn-sm" disabled={busy} onClick={() => setShowPaste((v) => !v)}>
              {showPaste ? 'Hide Paste Box' : 'Paste JSON / Netscape'}
            </button>
            {hasCookiesFile && (
              <>
                <span style={{ fontSize: 12, color: 'var(--success)', display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                  <CheckCircle2 size={13} /> Loaded locally
                </span>
                <button type="button" className="btn btn-sm btn-danger" disabled={busy} onClick={handleClearCookies}>
                  <Trash2 size={12} /> Clear
                </button>
              </>
            )}
          </div>
          {showPaste && (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
              <textarea
                rows={4}
                className="input mono"
                style={{ fontSize: 11.5, resize: 'vertical' }}
                placeholder='Paste JSON cookie array [{"domain":".youtube.com",...}] or Netscape cookies.txt...'
                value={pasteText}
                onChange={(e) => setPasteText(e.target.value)}
              />
              <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
                <button type="button" className="btn btn-sm btn-primary" disabled={busy || !pasteText.trim()} onClick={handlePasteSave}>
                  Save Cookies
                </button>
              </div>
            </div>
          )}
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            Accepts browser JSON cookie arrays or Netscape <code className="mono">cookies.txt</code> (stored privately inside local <code className="mono">server/data/</code>, never uploaded externally).
          </div>
        </div>
      )}

      {cookieSource === 'browser' && (
        <div style={{ display: 'flex', flexDirection: 'column', gap: 8 }}>
          <div style={{ display: 'flex', alignItems: 'center', gap: 10, flexWrap: 'wrap' }}>
            <span style={{ fontSize: 12, color: 'var(--text-secondary)' }}>Browser profile:</span>
            <select
              className="select"
              value={browser}
              disabled={busy}
              onChange={(e) => handleBrowserChange(e.target.value)}
            >
              {BROWSER_OPTIONS.map((b) => (
                <option key={b.id} value={b.id}>{b.label}</option>
              ))}
            </select>
          </div>
          <div style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
            Uses <code className="mono">--cookies-from-browser {browser}</code>. On Windows, Chrome/Edge lock their cookie DB while open — use Firefox, close Chrome/Edge before importing, or upload <code className="mono">cookies.txt</code>.
          </div>
        </div>
      )}

      {error && <div className="notice-bar error" style={{ padding: '7px 10px', fontSize: 12 }}>{error}</div>}
      {statusMsg && <div style={{ fontSize: 11.5, color: 'var(--success)' }}>{statusMsg}</div>}
    </div>
  );
}
