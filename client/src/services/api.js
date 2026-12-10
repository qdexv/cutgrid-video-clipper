async function requestJson(url, options = {}) {
  const res = await fetch(url, {
    headers: {
      ...(options.body && !(options.body instanceof FormData) ? { 'Content-Type': 'application/json' } : {}),
      ...(options.headers || {})
    },
    ...options
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) {
    throw new Error(data.error || `Request failed (${res.status})`);
  }
  return data;
}

export const api = {
  getSystem: () => requestJson('/api/system'),
  getSettings: () => requestJson('/api/settings'),
  saveSettings: (patch) => requestJson('/api/settings', { method: 'PUT', body: JSON.stringify(patch) }),
  cleanupTemp: () => requestJson('/api/system/cleanup-temp', { method: 'POST' }),
  downloadWhisperModel: (modelName) => requestJson('/api/system/speech-model/download', {
    method: 'POST',
    body: JSON.stringify({ modelName })
  }),
  uploadYtdlpCookies: (fileOrText) => {
    if (typeof fileOrText === 'string') {
      return requestJson('/api/system/ytdlp-cookies', {
        method: 'POST',
        body: JSON.stringify({ content: fileOrText })
      });
    }
    const form = new FormData();
    form.append('cookies', fileOrText);
    return requestJson('/api/system/ytdlp-cookies', { method: 'POST', body: form });
  },
  clearYtdlpCookies: () => requestJson('/api/system/ytdlp-cookies', { method: 'DELETE' }),

  listProjects: () => requestJson('/api/projects'),
  getProject: (projectId) => requestJson(`/api/projects/${projectId}`),
  deleteProject: (projectId) => requestJson(`/api/projects/${projectId}`, { method: 'DELETE' }),
  importVideoFromUrl: (payload) => requestJson('/api/projects/import-url', {
    method: 'POST',
    body: JSON.stringify(payload)
  }),
  getWaveform: (projectId) => requestJson(`/api/projects/${projectId}/waveform`),

  startAnalysis: (projectId, options = {}) => requestJson(`/api/projects/${projectId}/analyze`, {
    method: 'POST',
    body: JSON.stringify(options)
  }),
  regenerateClips: (projectId, options = {}) => requestJson(`/api/projects/${projectId}/regenerate`, {
    method: 'POST',
    body: JSON.stringify(options)
  }),
  cancelProjectJobs: (projectId) => requestJson(`/api/projects/${projectId}/cancel`, { method: 'POST' }),

  createClip: (projectId, payload) => requestJson(`/api/projects/${projectId}/clips`, {
    method: 'POST',
    body: JSON.stringify(payload)
  }),
  updateClip: (projectId, clipId, patch) => requestJson(`/api/projects/${projectId}/clips/${clipId}`, {
    method: 'PATCH',
    body: JSON.stringify(patch)
  }),
  retrackClip: (projectId, clipId) => requestJson(`/api/projects/${projectId}/clips/${clipId}/retrack`, {
    method: 'POST'
  }),
  deleteClip: (projectId, clipId) => requestJson(`/api/projects/${projectId}/clips/${clipId}`, {
    method: 'DELETE'
  }),

  listExports: (projectId = null) => requestJson(projectId ? `/api/exports?projectId=${projectId}` : '/api/exports'),
  exportClip: (projectId, clipId, options) => requestJson(`/api/projects/${projectId}/clips/${clipId}/export`, {
    method: 'POST',
    body: JSON.stringify(options)
  }),
  exportBatch: (projectId, options) => requestJson(`/api/projects/${projectId}/export-batch`, {
    method: 'POST',
    body: JSON.stringify(options)
  }),

  uploadVideoWithProgress: (file, projectName, onProgress) => new Promise((resolve, reject) => {
    const form = new FormData();
    if (projectName) form.append('name', projectName);
    form.append('video', file);

    const xhr = new XMLHttpRequest();
    xhr.open('POST', '/api/projects/import');

    xhr.upload.onprogress = (e) => {
      if (e.lengthComputable && onProgress) {
        onProgress((e.loaded / e.total) * 100, e.loaded, e.total);
      }
    };

    xhr.onload = () => {
      let data = {};
      try {
        data = JSON.parse(xhr.responseText || '{}');
      } catch {
        data = {};
      }
      if (xhr.status >= 200 && xhr.status < 300) {
        resolve(data);
      } else {
        reject(new Error(data.error || `Upload failed (${xhr.status})`));
      }
    };

    xhr.onerror = () => reject(new Error('Network error while uploading video to local server'));
    xhr.send(form);
  })
};
