import React, { useEffect, useRef, useState } from 'react';
import { formatTime } from '../utils/format.js';

const CHANNEL_CONFIG = [
  { key: 'highlightScore', label: 'Highlight Score', color: '#D99B38', width: 2 },
  { key: 'audioIntensity', label: 'Audio Energy', color: '#5EA678', width: 1.3 },
  { key: 'motionIntensity', label: 'Motion Flow', color: '#6E94C4', width: 1.3 },
  { key: 'speechActivity', label: 'Speech Cadence', color: '#9D85BE', width: 1.2 },
  { key: 'audioVariation', label: 'Audio Spikes', color: '#C47A5A', width: 1.2 },
  { key: 'sceneChange', label: 'Scene Delta', color: '#8A8A8A', width: 1.1 }
];

export default function SignalAnalysisChart({
  duration = 0,
  timeline = [],
  sceneCuts = [],
  silenceIntervals = [],
  clips = [],
  onSelectClip
}) {
  const wrapRef = useRef(null);
  const canvasRef = useRef(null);
  const [visible, setVisible] = useState({
    highlightScore: true,
    audioIntensity: true,
    motionIntensity: true,
    speechActivity: false,
    audioVariation: false,
    sceneChange: false
  });
  const [hoverInfo, setHoverInfo] = useState(null);
  const [sizeTick, setSizeTick] = useState(0);

  useEffect(() => {
    const el = wrapRef.current;
    if (!el || typeof ResizeObserver === 'undefined') return undefined;
    const ro = new ResizeObserver(() => setSizeTick((n) => n + 1));
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = Math.round(rect.width * dpr);
    canvas.height = Math.round(rect.height * dpr);

    const ctx = canvas.getContext('2d');
    ctx.scale(dpr, dpr);

    const W = rect.width;
    const H = rect.height;
    const topPad = 24;
    const botPad = 22;
    const plotH = Math.max(40, H - topPad - botPad);
    const totalDur = Math.max(1, Number(duration) || (timeline.length * 0.5) || 1);

    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, W, H);

    // Subtle horizontal percentage grid lines
    ctx.strokeStyle = '#1e1e1e';
    ctx.lineWidth = 1;
    for (const frac of [0.25, 0.5, 0.75, 1.0]) {
      const y = topPad + plotH * (1 - frac);
      ctx.beginPath();
      ctx.moveTo(0, y);
      ctx.lineTo(W, y);
      ctx.stroke();
    }

    // Silence dead zones
    ctx.fillStyle = 'rgba(255, 255, 255, 0.035)';
    for (const iv of silenceIntervals) {
      const x1 = (iv.start / totalDur) * W;
      const x2 = (iv.end / totalDur) * W;
      ctx.fillRect(x1, topPad, Math.max(1, x2 - x1), plotH);
    }

    // Generated clip regions
    clips.forEach((clip, idx) => {
      const x1 = Math.max(0, (clip.startTime / totalDur) * W);
      const x2 = Math.min(W, (clip.endTime / totalDur) * W);
      const cw = Math.max(2, x2 - x1);
      ctx.fillStyle = 'rgba(217, 155, 56, 0.12)';
      ctx.fillRect(x1, topPad, cw, plotH);
      ctx.strokeStyle = 'rgba(217, 155, 56, 0.45)';
      ctx.strokeRect(x1 + 0.5, topPad + 0.5, cw - 1, plotH - 1);

      if (cw >= 22) {
        ctx.fillStyle = '#D99B38';
        ctx.font = '600 10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
        ctx.fillText(`#${idx + 1}`, x1 + 4, topPad - 7);
      }
    });

    // Scene cut markers
    ctx.fillStyle = 'rgba(245, 245, 245, 0.22)';
    for (const cut of sceneCuts) {
      const x = (cut.timestamp / totalDur) * W;
      ctx.fillRect(x - 0.5, topPad, 1, plotH);
    }

    // Plot signal channels
    if (timeline.length > 1) {
      for (const ch of CHANNEL_CONFIG) {
        if (!visible[ch.key]) continue;
        ctx.beginPath();
        ctx.strokeStyle = ch.color;
        ctx.lineWidth = ch.width;
        const step = Math.max(1, Math.floor(timeline.length / Math.max(150, W)));
        let started = false;
        for (let i = 0; i < timeline.length; i += step) {
          const pt = timeline[i];
          const x = (pt.t / totalDur) * W;
          const v = Math.max(0, Math.min(1, Number(pt[ch.key] || 0)));
          const y = topPad + plotH * (1 - v);
          if (!started) {
            ctx.moveTo(x, y);
            started = true;
          } else {
            ctx.lineTo(x, y);
          }
        }
        ctx.stroke();
      }
    }

    // Bottom time ruler
    ctx.fillStyle = '#151515';
    ctx.fillRect(0, H - botPad, W, botPad);
    ctx.strokeStyle = '#292929';
    ctx.beginPath();
    ctx.moveTo(0, H - botPad);
    ctx.lineTo(W, H - botPad);
    ctx.stroke();

    const tickTarget = Math.max(4, Math.floor(W / 95));
    const rawStep = totalDur / tickTarget;
    const steps = [1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = steps.find((s) => s >= rawStep) || 600;
    ctx.fillStyle = '#888888';
    ctx.font = '10.5px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let t = 0; t <= totalDur; t += step) {
      const x = (t / totalDur) * W;
      ctx.fillText(formatTime(t, false), Math.min(W - 38, x + 3), H - 7);
    }

    // Hover crosshair
    if (hoverInfo) {
      ctx.strokeStyle = 'rgba(245, 245, 245, 0.65)';
      ctx.lineWidth = 1;
      ctx.beginPath();
      ctx.moveTo(hoverInfo.x, topPad);
      ctx.lineTo(hoverInfo.x, H - botPad);
      ctx.stroke();
    }
  }, [duration, timeline, sceneCuts, silenceIntervals, clips, visible, hoverInfo, sizeTick]);

  const handleMouseMove = (e) => {
    const canvas = canvasRef.current;
    if (!canvas || !timeline.length) return;
    const rect = canvas.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const totalDur = Math.max(1, Number(duration) || timeline.length * 0.5);
    const t = (x / Math.max(1, rect.width)) * totalDur;
    const binIdx = Math.max(0, Math.min(timeline.length - 1, Math.round(t / 0.5)));
    const pt = timeline[binIdx];
    const matchingClip = clips.find((c) => t >= c.startTime && t <= c.endTime) || null;
    setHoverInfo({ x, t, pt, matchingClip });
  };

  const handleClick = (e) => {
    if (!onSelectClip || !canvasRef.current) return;
    const rect = canvasRef.current.getBoundingClientRect();
    const x = Math.max(0, Math.min(rect.width, e.clientX - rect.left));
    const totalDur = Math.max(1, Number(duration) || 1);
    const t = (x / Math.max(1, rect.width)) * totalDur;
    const matchingClip = clips.find((c) => t >= c.startTime && t <= c.endTime);
    if (matchingClip) {
      onSelectClip(matchingClip.id);
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', flexWrap: 'wrap', gap: 8 }}>
        <div className="pill-group">
          {CHANNEL_CONFIG.map((ch) => (
            <button
              key={ch.key}
              type="button"
              className={`pill ${visible[ch.key] ? 'active' : ''}`}
              style={{ display: 'inline-flex', alignItems: 'center', gap: 6, padding: '4px 9px', fontSize: 11.5 }}
              onClick={() => setVisible((prev) => ({ ...prev, [ch.key]: !prev[ch.key] }))}
            >
              <span style={{ width: 8, height: 8, borderRadius: 2, background: ch.color, display: 'inline-block' }} />
              {ch.label}
            </button>
          ))}
        </div>
        <span style={{ fontSize: 11.5, color: 'var(--text-secondary)' }}>
          Click shaded clip regions to open in Editor
        </span>
      </div>

      <div
        ref={wrapRef}
        style={{
          position: 'relative',
          height: 190,
          border: '1px solid var(--border)',
          borderRadius: 6,
          overflow: 'hidden',
          background: '#101010',
          cursor: hoverInfo?.matchingClip ? 'pointer' : 'crosshair'
        }}
      >
        <canvas
          ref={canvasRef}
          style={{ width: '100%', height: '100%', display: 'block' }}
          onMouseMove={handleMouseMove}
          onMouseLeave={() => setHoverInfo(null)}
          onClick={handleClick}
        />

        {hoverInfo?.pt && (
          <div
            className="mono"
            style={{
              position: 'absolute',
              top: 6,
              left: 8,
              background: 'rgba(16, 16, 16, 0.92)',
              border: '1px solid var(--border-strong)',
              borderRadius: 5,
              padding: '4px 8px',
              fontSize: 11,
              display: 'flex',
              gap: 10,
              flexWrap: 'wrap',
              pointerEvents: 'none'
            }}
          >
            <span style={{ color: '#F5F5F5', fontWeight: 600 }}>{formatTime(hoverInfo.t)}</span>
            <span style={{ color: '#D99B38' }}>Score {Math.round((hoverInfo.pt.highlightScore || 0) * 100)}</span>
            <span style={{ color: '#5EA678' }}>Audio {Math.round((hoverInfo.pt.audioIntensity || 0) * 100)}% ({hoverInfo.pt.dbfs > -90 ? `${hoverInfo.pt.dbfs.toFixed(1)} dB` : 'silent'})</span>
            <span style={{ color: '#6E94C4' }}>Motion {Math.round((hoverInfo.pt.motionIntensity || 0) * 100)}%</span>
            <span style={{ color: '#9D85BE' }}>Speech {Math.round((hoverInfo.pt.speechActivity || 0) * 100)}%</span>
            {hoverInfo.matchingClip && (
              <span style={{ color: '#D99B38' }}>[{hoverInfo.matchingClip.title}]</span>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
