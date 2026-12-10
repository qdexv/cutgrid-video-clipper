import React, { useEffect, useRef, useState } from 'react';
import { formatTime } from '../utils/format.js';

export default function WaveformTimeline({
  duration = 0,
  currentTime = 0,
  waveformPeaks = [],
  analysisTimeline = [],
  sceneCuts = [],
  silenceIntervals = [],
  activeClip = null,
  zoomToClip = false,
  overlayChannel = 'highlightScore',
  onSeek,
  onChangeClipBounds
}) {
  const canvasRef = useRef(null);
  const dragRef = useRef(null);
  const [hoverTime, setHoverTime] = useState(null);

  const viewStart = zoomToClip && activeClip
    ? Math.max(0, activeClip.startTime - Math.max(6, activeClip.duration * 0.35))
    : 0;
  const viewEnd = zoomToClip && activeClip
    ? Math.min(duration || 1, activeClip.endTime + Math.max(6, activeClip.duration * 0.35))
    : Math.max(duration || 1, 1);
  const viewSpan = Math.max(0.5, viewEnd - viewStart);

  const xToTime = (clientX) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect || rect.width <= 0) return viewStart;
    const ratio = Math.max(0, Math.min(1, (clientX - rect.left) / rect.width));
    return viewStart + ratio * viewSpan;
  };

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
    const rulerH = 22;
    const bodyTop = rulerH;
    const bodyH = H - rulerH;

    ctx.fillStyle = '#101010';
    ctx.fillRect(0, 0, W, H);

    // Ruler background & timestamps
    ctx.fillStyle = '#161616';
    ctx.fillRect(0, 0, W, rulerH);
    ctx.strokeStyle = '#292929';
    ctx.beginPath();
    ctx.moveTo(0, rulerH);
    ctx.lineTo(W, rulerH);
    ctx.stroke();

    const approxTicks = Math.max(4, Math.floor(W / 90));
    const rawStep = viewSpan / approxTicks;
    const niceSteps = [0.5, 1, 2, 5, 10, 15, 30, 60, 120, 300, 600];
    const step = niceSteps.find((s) => s >= rawStep) || 600;
    const firstTick = Math.ceil(viewStart / step) * step;

    ctx.fillStyle = '#888888';
    ctx.font = '11px ui-monospace, SFMono-Regular, Menlo, monospace';
    for (let t = firstTick; t <= viewEnd; t += step) {
      const x = ((t - viewStart) / viewSpan) * W;
      ctx.strokeStyle = '#292929';
      ctx.beginPath();
      ctx.moveTo(x, rulerH - 5);
      ctx.lineTo(x, H);
      ctx.stroke();
      ctx.fillText(formatTime(t, step < 5), x + 4, 15);
    }

    // Silence intervals shading
    ctx.fillStyle = 'rgba(255, 255, 255, 0.03)';
    for (const iv of silenceIntervals) {
      if (iv.end < viewStart || iv.start > viewEnd) continue;
      const x1 = Math.max(0, ((iv.start - viewStart) / viewSpan) * W);
      const x2 = Math.min(W, ((iv.end - viewStart) / viewSpan) * W);
      ctx.fillRect(x1, bodyTop, Math.max(1, x2 - x1), bodyH);
    }

    // Audio waveform peaks
    const midY = bodyTop + bodyH * 0.56;
    const waveHalfH = bodyH * 0.34;
    if (waveformPeaks.length > 0 && duration > 0) {
      ctx.fillStyle = '#3b3b3b';
      const totalBuckets = waveformPeaks.length;
      for (let px = 0; px < W; px += 2) {
        const tA = viewStart + (px / W) * viewSpan;
        const tB = viewStart + ((px + 2) / W) * viewSpan;
        const iStart = Math.max(0, Math.floor((tA / duration) * totalBuckets));
        const iEnd = Math.min(totalBuckets - 1, Math.ceil((tB / duration) * totalBuckets));
        let minV = 0;
        let maxV = 0;
        for (let idx = iStart; idx <= iEnd; idx++) {
          const pair = waveformPeaks[idx];
          if (pair[0] < minV) minV = pair[0];
          if (pair[1] > maxV) maxV = pair[1];
        }
        const top = midY - maxV * waveHalfH;
        const bot = midY - minV * waveHalfH;
        ctx.fillRect(px, top, 1.5, Math.max(1.5, bot - top));
      }
    }

    // Signal curve overlay (selectable channel)
    const channelColors = {
      highlightScore: 'rgba(217, 155, 56, 0.88)',
      audioIntensity: 'rgba(94, 166, 120, 0.88)',
      motionIntensity: 'rgba(110, 148, 196, 0.88)',
      speechActivity: 'rgba(157, 133, 190, 0.88)'
    };
    if (analysisTimeline.length > 1) {
      ctx.beginPath();
      ctx.strokeStyle = channelColors[overlayChannel] || channelColors.highlightScore;
      ctx.lineWidth = 1.5;
      let started = false;
      for (const pt of analysisTimeline) {
        if (pt.t < viewStart - 1 || pt.t > viewEnd + 1) continue;
        const x = ((pt.t - viewStart) / viewSpan) * W;
        const val = Math.max(0, Math.min(1, Number(pt[overlayChannel] ?? pt.highlightScore ?? 0)));
        const y = bodyTop + bodyH - val * (bodyH * 0.82) - 4;
        if (!started) {
          ctx.moveTo(x, y);
          started = true;
        } else {
          ctx.lineTo(x, y);
        }
      }
      ctx.stroke();
    }

    // Scene cut markers at top of body
    ctx.fillStyle = '#8b8b8b';
    for (const cut of sceneCuts) {
      if (cut.timestamp < viewStart || cut.timestamp > viewEnd) continue;
      const x = ((cut.timestamp - viewStart) / viewSpan) * W;
      ctx.fillRect(x - 0.5, bodyTop, 1, 10);
    }

    // Active clip selection region + handles
    if (activeClip) {
      const xStart = ((activeClip.startTime - viewStart) / viewSpan) * W;
      const xEnd = ((activeClip.endTime - viewStart) / viewSpan) * W;
      const clampedStart = Math.max(0, xStart);
      const clampedEnd = Math.min(W, xEnd);

      if (clampedEnd > clampedStart) {
        ctx.fillStyle = 'rgba(217, 155, 56, 0.16)';
        ctx.fillRect(clampedStart, bodyTop, clampedEnd - clampedStart, bodyH);
        ctx.strokeStyle = '#D99B38';
        ctx.lineWidth = 1.5;
        ctx.strokeRect(clampedStart, bodyTop + 0.5, clampedEnd - clampedStart, bodyH - 1);
      }

      // Draw handles if visible inside view
      const drawHandle = (xPos) => {
        if (xPos < -6 || xPos > W + 6) return;
        ctx.fillStyle = '#D99B38';
        ctx.fillRect(xPos - 4, bodyTop, 8, bodyH);
        ctx.fillStyle = '#101010';
        ctx.fillRect(xPos - 1, bodyTop + bodyH * 0.35, 2, bodyH * 0.3);
      };
      drawHandle(xStart);
      drawHandle(xEnd);
    }

    // Playhead
    if (currentTime >= viewStart && currentTime <= viewEnd) {
      const px = ((currentTime - viewStart) / viewSpan) * W;
      ctx.strokeStyle = '#F5F5F5';
      ctx.lineWidth = 1.5;
      ctx.beginPath();
      ctx.moveTo(px, 0);
      ctx.lineTo(px, H);
      ctx.stroke();

      ctx.fillStyle = '#F5F5F5';
      ctx.beginPath();
      ctx.moveTo(px - 5, 0);
      ctx.lineTo(px + 5, 0);
      ctx.lineTo(px, 7);
      ctx.closePath();
      ctx.fill();
    }
  }, [duration, currentTime, waveformPeaks, analysisTimeline, sceneCuts, silenceIntervals, activeClip, viewStart, viewEnd, viewSpan, overlayChannel]);

  const handleMouseDown = (e) => {
    const rect = canvasRef.current?.getBoundingClientRect();
    if (!rect) return;
    const t = xToTime(e.clientX);

    if (activeClip && onChangeClipBounds) {
      const xStart = rect.left + ((activeClip.startTime - viewStart) / viewSpan) * rect.width;
      const xEnd = rect.left + ((activeClip.endTime - viewStart) / viewSpan) * rect.width;
      if (Math.abs(e.clientX - xStart) <= 10) {
        dragRef.current = { mode: 'start', start: activeClip.startTime, end: activeClip.endTime };
        return;
      }
      if (Math.abs(e.clientX - xEnd) <= 10) {
        dragRef.current = { mode: 'end', start: activeClip.startTime, end: activeClip.endTime };
        return;
      }
    }

    dragRef.current = { mode: 'seek' };
    if (onSeek) onSeek(t);
  };

  useEffect(() => {
    const onMove = (e) => {
      if (!dragRef.current) return;
      const t = xToTime(e.clientX);
      if (dragRef.current.mode === 'seek') {
        if (onSeek) onSeek(t);
      } else if (dragRef.current.mode === 'start' && activeClip && onChangeClipBounds) {
        const nextStart = Math.max(0, Math.min(activeClip.endTime - 0.5, t));
        onChangeClipBounds(Number(nextStart.toFixed(2)), activeClip.endTime, false);
      } else if (dragRef.current.mode === 'end' && activeClip && onChangeClipBounds) {
        const nextEnd = Math.min(duration, Math.max(activeClip.startTime + 0.5, t));
        onChangeClipBounds(activeClip.startTime, Number(nextEnd.toFixed(2)), false);
      }
    };

    const onUp = (e) => {
      if (!dragRef.current) return;
      const mode = dragRef.current.mode;
      const t = xToTime(e.clientX);
      dragRef.current = null;
      if (mode === 'start' && activeClip && onChangeClipBounds) {
        const nextStart = Math.max(0, Math.min(activeClip.endTime - 0.5, t));
        onChangeClipBounds(Number(nextStart.toFixed(2)), activeClip.endTime, true);
      } else if (mode === 'end' && activeClip && onChangeClipBounds) {
        const nextEnd = Math.min(duration, Math.max(activeClip.startTime + 0.5, t));
        onChangeClipBounds(activeClip.startTime, Number(nextEnd.toFixed(2)), true);
      }
    };

    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
    return () => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
    };
  });

  return (
    <div
      className="timeline-canvas-wrap"
      onMouseDown={handleMouseDown}
      onMouseMove={(e) => setHoverTime(xToTime(e.clientX))}
      onMouseLeave={() => setHoverTime(null)}
    >
      <canvas ref={canvasRef} />
      {hoverTime !== null && (
        <div
          className="mono"
          style={{
            position: 'absolute',
            top: 3,
            right: 8,
            fontSize: 11,
            color: 'var(--text-secondary)',
            pointerEvents: 'none',
            background: 'rgba(16,16,16,0.85)',
            padding: '1px 6px',
            borderRadius: 4
          }}
        >
          {formatTime(hoverTime)}
        </div>
      )}
    </div>
  );
}
