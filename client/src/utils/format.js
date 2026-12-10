export function formatTime(seconds, showTenths = true) {
  const s = Math.max(0, Number(seconds) || 0);
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  const secInt = Math.floor(secs);
  const tenths = Math.floor((secs - secInt) * 10);

  const mm = String(mins).padStart(2, '0');
  const ss = String(secInt).padStart(2, '0');
  const base = hrs > 0 ? `${hrs}:${mm}:${ss}` : `${mm}:${ss}`;
  return showTenths ? `${base}.${tenths}` : base;
}

export function formatBytes(bytes) {
  const b = Number(bytes) || 0;
  if (b === 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const idx = Math.min(units.length - 1, Math.floor(Math.log(b) / Math.log(1024)));
  const val = b / Math.pow(1024, idx);
  return `${val >= 10 || idx === 0 ? val.toFixed(0) : val.toFixed(1)} ${units[idx]}`;
}

export function formatEta(seconds) {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds)) return 'Calculating...';
  if (seconds <= 1) return '< 1s';
  if (seconds < 60) return `${Math.round(seconds)}s`;
  const m = Math.floor(seconds / 60);
  const s = Math.round(seconds % 60);
  return `${m}m ${s}s`;
}

export function interpolateCropPosition(keyframes, relTimeSec, fallbackX = 0.5, fallbackY = 0.5) {
  if (!Array.isArray(keyframes) || keyframes.length === 0) {
    return { xNorm: fallbackX, yNorm: fallbackY };
  }
  if (keyframes.length === 1 || relTimeSec <= keyframes[0].t) {
    return { xNorm: keyframes[0].xNorm, yNorm: keyframes[0].yNorm };
  }
  const last = keyframes[keyframes.length - 1];
  if (relTimeSec >= last.t) {
    return { xNorm: last.xNorm, yNorm: last.yNorm };
  }
  for (let i = 0; i < keyframes.length - 1; i++) {
    const a = keyframes[i];
    const b = keyframes[i + 1];
    if (relTimeSec >= a.t && relTimeSec <= b.t) {
      const span = Math.max(1e-4, b.t - a.t);
      const frac = (relTimeSec - a.t) / span;
      return {
        xNorm: a.xNorm + (b.xNorm - a.xNorm) * frac,
        yNorm: a.yNorm + (b.yNorm - a.yNorm) * frac
      };
    }
  }
  return { xNorm: fallbackX, yNorm: fallbackY };
}
