import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import path from 'node:path';
import { after, before, test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { FFMPEG_PATH, FFPROBE_PATH, YTDLP_COOKIES_PATH } from '../src/config/index.js';
import { scoreHighlights } from '../src/detectors/highlightScorer.js';
import { runVisualAnalysisWithFfmpeg } from '../src/detectors/sceneDetector.js';
import ffmpegStatic from 'ffmpeg-static';
import ffprobeStatic from 'ffprobe-static';
import { buildCropFilterString, computeOutputGeometry } from '../src/processors/cropProcessor.js';
import { buildYtDlpAuthArgs, downloadVideoFromUrl, parseYtDlpProgressLine } from '../src/services/linkImporter.js';
import { spawnStreamingProcess } from '../src/utils/exec.js';
import { isAllowedOrigin } from '../src/utils/paths.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SERVER_ROOT = path.resolve(__dirname, '..');
const FIXTURES_DIR = path.join(__dirname, '.fixtures');
const TEST_PORT = 4199;
const BASE_URL = `http://127.0.0.1:${TEST_PORT}`;

let serverProcess = null;
const createdProjectIds = [];
const exportedFilesToClean = [];

async function waitForServer(timeoutMs = 15000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(`${BASE_URL}/api/system`);
      if (res.ok) return await res.json();
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 250));
  }
  throw new Error('Test server failed to start in time');
}

async function generateSyntheticVideo(outPath, ffmpegArgs) {
  await spawnStreamingProcess(FFMPEG_PATH, ['-hide_banner', '-loglevel', 'error', ...ffmpegArgs, '-y', outPath], {
    timeoutMs: 60_000
  });
}

async function uploadFixture(filePath, name) {
  const buf = await fs.readFile(filePath);
  const form = new FormData();
  form.append('name', name);
  form.append('video', new Blob([buf]), path.basename(filePath));
  const res = await fetch(`${BASE_URL}/api/projects/import`, { method: 'POST', body: form });
  const data = await res.json();
  return { status: res.status, data };
}

async function waitForProjectReady(projectId, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${BASE_URL}/api/projects/${projectId}`);
    const data = await res.json();
    const job = data.activeJob || data.recentJobs?.[0];
    if (data.project.status === 'ready') return data;
    if (data.project.status === 'error' || job?.status === 'failed') {
      throw new Error(`Analysis failed: ${data.project.errorMessage || job?.errorMessage}`);
    }
    if (data.project.status === 'cancelled') return data;
    await new Promise((r) => setTimeout(r, 400));
  }
  throw new Error('Timed out waiting for analysis');
}

async function waitForJobCompletion(projectId, jobId, timeoutMs = 90_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    const res = await fetch(`${BASE_URL}/api/projects/${projectId}`);
    const data = await res.json();
    const job = data.recentJobs?.find((j) => j.id === jobId);
    if (job?.status === 'completed') return data;
    if (job?.status === 'failed') throw new Error(`Job failed: ${job.errorMessage}`);
    if (job?.status === 'cancelled') return data;
    await new Promise((r) => setTimeout(r, 350));
  }
  throw new Error('Timed out waiting for job');
}

before(async () => {
  await fs.mkdir(FIXTURES_DIR, { recursive: true });

  // 1. Landscape 1280x720 20s video with changing scenes, moving object, silence + loud audio bursts
  await generateSyntheticVideo(path.join(FIXTURES_DIR, 'landscape_highlights.mp4'), [
    '-f', 'lavfi', '-i', 'testsrc2=size=1280x720:rate=30:duration=7',
    '-f', 'lavfi', '-i', 'smptebars=size=1280x720:rate=30:duration=6',
    '-f', 'lavfi', '-i', 'rgbtestsrc=size=1280x720:rate=30:duration=7',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=6',
    '-f', 'lavfi', '-i', 'sine=frequency=440:sample_rate=48000:duration=8',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo:d=6',
    '-filter_complex', '[0:v][1:v][2:v]concat=n=3:v=1:a=0,drawbox=x=\'mod(t*180,1060)\':y=180:w=160:h=340:color=white@0.95:t=fill[v];[3:a][4:a][5:a]concat=n=3:v=0:a=1[a]',
    '-map', '[v]', '-map', '[a]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
  ]);

  // 2. Short 6s video without audio
  await generateSyntheticVideo(path.join(FIXTURES_DIR, 'short_silent.mp4'), [
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=6',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an'
  ]);

  // 3. Portrait 720x1280 video with two audio tracks
  await generateSyntheticVideo(path.join(FIXTURES_DIR, 'portrait_multitrack.mp4'), [
    '-f', 'lavfi', '-i', 'testsrc2=size=720x1280:rate=30:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=320:sample_rate=48000:duration=8',
    '-f', 'lavfi', '-i', 'sine=frequency=660:sample_rate=48000:duration=8',
    '-map', '0:v', '-map', '1:a', '-map', '2:a',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
  ]);

  // 4. Static video (minimal movement) + frequent scene cuts video
  await generateSyntheticVideo(path.join(FIXTURES_DIR, 'static_calm.mp4'), [
    '-f', 'lavfi', '-i', 'color=c=gray:size=640x360:rate=15:duration=7',
    '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=7',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-c:a', 'aac'
  ]);

  // 5. Variable frame rate (VFR) video via alternating frame timestamps
  await generateSyntheticVideo(path.join(FIXTURES_DIR, 'vfr_test.mkv'), [
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=30:duration=6',
    '-vf', "setpts='if(lt(mod(N,4),2),PTS*0.7,PTS*1.3)'",
    '-fps_mode', 'vfr',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an'
  ]);

  // 6. Frequent scene changes video (rapid cuts every 1s)
  await generateSyntheticVideo(path.join(FIXTURES_DIR, 'rapid_cuts.mp4'), [
    '-f', 'lavfi', '-i', 'testsrc2=size=640x360:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'smptebars=size=640x360:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'color=c=blue:size=640x360:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'rgbtestsrc=size=640x360:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'color=c=red:size=640x360:rate=24:duration=1',
    '-f', 'lavfi', '-i', 'testsrc=size=640x360:rate=24:duration=1',
    '-filter_complex', '[0:v][1:v][2:v][3:v][4:v][5:v]concat=n=6:v=1:a=0[v]',
    '-map', '[v]',
    '-c:v', 'libx264', '-preset', 'ultrafast', '-pix_fmt', 'yuv420p', '-an'
  ]);

  // 6. Corrupted MP4 & unsupported .txt
  await fs.writeFile(path.join(FIXTURES_DIR, 'corrupted.mp4'), Buffer.from('not-a-valid-mp4-header-1234567890'));
  await fs.writeFile(path.join(FIXTURES_DIR, 'notes.txt'), 'not a video');

  const { spawn } = await import('node:child_process');
  let serverErr = '';
  serverProcess = spawn('node', ['src/index.js'], {
    cwd: SERVER_ROOT,
    env: { ...process.env, PORT: String(TEST_PORT), HOST: '127.0.0.1' },
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe']
  });
  serverProcess.stderr.on('data', (d) => {
    serverErr += d.toString();
  });

  try {
    await waitForServer();
  } catch (err) {
    throw new Error(`${err.message}\nServer stderr:\n${serverErr}`);
  }
});

after(async () => {
  for (const pid of createdProjectIds) {
    await fetch(`${BASE_URL}/api/projects/${pid}`, { method: 'DELETE' }).catch(() => {});
  }
  for (const expPath of exportedFilesToClean) {
    await fs.rm(path.dirname(expPath), { recursive: true, force: true }).catch(() => {});
  }
  if (serverProcess && !serverProcess.killed) {
    serverProcess.kill();
  }
  await fs.rm(FIXTURES_DIR, { recursive: true, force: true }).catch(() => {});
});

test('Unit: highlightScorer normalizes without AI & re-normalizes when audio is absent', () => {
  const res = scoreHighlights({
    duration: 20,
    hasAudio: false,
    motionBins: Array.from({ length: 40 }, (_, i) => ({ t: i * 0.5, motionIntensity: i >= 12 && i <= 18 ? 0.9 : 0.1 })),
    sceneBins: Array.from({ length: 40 }, (_, i) => ({ t: i * 0.5, sceneChange: i === 14 ? 0.85 : 0.05 })),
    settings: { highlightSensitivity: 0.6, minClipSpacingSeconds: 6 }
  });
  assert.equal(res.weightsUsed.audioIntensity, 0);
  assert.ok(Math.abs((res.weightsUsed.motionIntensity + res.weightsUsed.sceneChanges) - 1) < 1e-4);
  assert.ok(res.candidates.length >= 1);
  assert.ok(res.candidates[0].peakTime >= 5 && res.candidates[0].peakTime <= 10);
});

test('Unit: cropProcessor computes even dimensions and piecewise crop filter', () => {
  const geom = computeOutputGeometry(1920, 1080, '9:16', '1080p');
  assert.equal(geom.outW, 1080);
  assert.equal(geom.outH, 1920);

  const built = buildCropFilterString({
    srcWidth: 1920,
    srcHeight: 1080,
    aspectRatio: '9:16',
    resolution: '720p',
    cropMode: 'auto',
    cropKeyframes: [
      { t: 0, xNorm: 0.3, yNorm: 0.5 },
      { t: 5, xNorm: 0.7, yNorm: 0.5 }
    ]
  });
  assert.ok(built.filterChain.includes('setpts=PTS-STARTPTS'));
  assert.ok(built.filterChain.includes('crop=608:1080:'));
  assert.ok(built.filterChain.includes('scale=720:1280'));
});

test('Health & Security: health router endpoints, same-origin CORS, and invalid input rejections', async () => {
  const healthRes = await fetch(`${BASE_URL}/health`);
  assert.equal(healthRes.status, 200);
  const healthJson = await healthRes.json();
  assert.equal(healthJson.status, 'ok');
  assert.equal(healthJson.db, 'ok');

  const readyRes = await fetch(`${BASE_URL}/health/ready`);
  assert.equal(readyRes.status, 200);
  const readyJson = await readyRes.json();
  assert.equal(readyJson.status, 'ready');
  assert.equal(readyJson.capabilities.ffmpegOk, true);
  assert.ok(['opencv', 'ffmpeg-fallback'].includes(readyJson.capabilities.visualEngine));

  await fs.access(ffmpegStatic);
  await fs.access(ffprobeStatic.path);

  const apiHealthRes = await fetch(`${BASE_URL}/api/health`);
  assert.equal(apiHealthRes.status, 200);

  // Same-host Origin (e.g. Render deployment) is allowed while arbitrary external Origins are blocked
  assert.equal(isAllowedOrigin('https://cutgrid-video-clipper.onrender.com', 'cutgrid-video-clipper.onrender.com'), true);
  assert.equal(isAllowedOrigin('https://evil.example.com', 'cutgrid-video-clipper.onrender.com'), false);

  const foreignOriginRes = await fetch(`${BASE_URL}/api/system`, {
    headers: { Origin: 'https://evil.example.com' }
  });
  assert.equal(foreignOriginRes.status, 403);

  const badExt = await uploadFixture(path.join(FIXTURES_DIR, 'notes.txt'), 'Bad Ext');
  assert.equal(badExt.status, 400);

  const corrupt = await uploadFixture(path.join(FIXTURES_DIR, 'corrupted.mp4'), 'Corrupt');
  assert.equal(corrupt.status, 400);

  const invalidId = await fetch(`${BASE_URL}/api/projects/..%2F..%2Fetc/video`);
  assert.equal(invalidId.status, 400);
});

test('E2E: landscape video analysis -> clips -> edit -> 9:16 & 16:9 & WebM export verification', async () => {
  const { status, data } = await uploadFixture(path.join(FIXTURES_DIR, 'landscape_highlights.mp4'), 'Landscape E2E');
  assert.equal(status, 201);
  const projectId = data.project.id;
  createdProjectIds.push(projectId);

  assert.equal(data.project.width, 1280);
  assert.equal(data.project.height, 720);
  assert.equal(data.project.hasAudio, true);

  const analyzeRes = await fetch(`${BASE_URL}/api/projects/${projectId}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 6, minClipSpacingSeconds: 5, highlightSensitivity: 0.7 })
  });
  assert.equal(analyzeRes.status, 202);

  const ready = await waitForProjectReady(projectId);
  assert.equal(ready.project.status, 'ready');
  assert.ok(ready.clips.length >= 1, 'Expected at least 1 clip');

  const clip = ready.clips[0];
  assert.ok(clip.startTime >= 0 && clip.endTime <= ready.project.duration);
  assert.ok(clip.endTime > clip.startTime);
  assert.ok(clip.cropKeyframes.length >= 1);

  // Verify waveform & thumbnail endpoints work
  const wfRes = await fetch(`${BASE_URL}/api/projects/${projectId}/waveform`);
  assert.equal(wfRes.status, 200);
  const wfData = await wfRes.json();
  assert.ok(Array.isArray(wfData.peaks) && wfData.peaks.length > 0);

  const thumbRes = await fetch(`${BASE_URL}${clip.thumbnailUrl}`);
  assert.equal(thumbRes.status, 200);

  // Verify production frontend root serves cleanly
  const indexRes = await fetch(`${BASE_URL}/`);
  assert.equal(indexRes.status, 200);

  // Verify HTTP range streaming on source video
  const rangeRes = await fetch(`${BASE_URL}/api/projects/${projectId}/video`, {
    headers: { Range: 'bytes=0-1023' }
  });
  assert.equal(rangeRes.status, 206);

  // Edit clip trim + playback speed
  const patchRes = await fetch(`${BASE_URL}/api/projects/${projectId}/clips/${clip.id}`, {
    method: 'PATCH',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startTime: 2, endTime: 7, playbackSpeed: 1.25, cropMode: 'auto' })
  });
  assert.equal(patchRes.status, 200);

  // Export 9:16 vertical MP4
  const expVerticalRes = await fetch(`${BASE_URL}/api/projects/${projectId}/clips/${clip.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aspectRatio: '9:16', resolution: '720p', format: 'mp4', bitrate: '3M', fps: '30' })
  });
  assert.equal(expVerticalRes.status, 202);
  const expVData = await expVerticalRes.json();
  const afterVertical = await waitForJobCompletion(projectId, expVData.job.id);
  const verticalExport = afterVertical.exports.find((e) => e.id === expVData.exportId);
  assert.equal(verticalExport.status, 'completed');
  exportedFilesToClean.push(verticalExport.outputPath);

  const dlRes = await fetch(`${BASE_URL}${verticalExport.downloadUrl}`);
  assert.equal(dlRes.status, 200);

  // Probe vertical export with ffprobe to prove it is valid, playable, and exact 720x1280
  const { stdout: probeVOut } = await spawnStreamingProcess(FFPROBE_PATH, [
    '-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', verticalExport.outputPath
  ]);
  const probeV = JSON.parse(probeVOut);
  const vStream = probeV.streams.find((s) => s.codec_type === 'video');
  assert.equal(vStream.width, 720);
  assert.equal(vStream.height, 1280);
  assert.ok(Number(probeV.format.duration) > 2.5);

  // Export 16:9 landscape MP4
  const expLandRes = await fetch(`${BASE_URL}/api/projects/${projectId}/clips/${clip.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aspectRatio: '16:9', resolution: '480p', format: 'mp4', bitrate: '2M', fps: 'source' })
  });
  assert.equal(expLandRes.status, 202);
  const expLData = await expLandRes.json();
  const afterLand = await waitForJobCompletion(projectId, expLData.job.id);
  const landExport = afterLand.exports.find((e) => e.id === expLData.exportId);
  assert.equal(landExport.status, 'completed');
  exportedFilesToClean.push(landExport.outputPath);

  // Export 1:1 square WebM
  const expWebmRes = await fetch(`${BASE_URL}/api/projects/${projectId}/clips/${clip.id}/export`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ aspectRatio: '1:1', resolution: '480p', format: 'webm', bitrate: '1500k', fps: '24' })
  });
  assert.equal(expWebmRes.status, 202);
  const expWData = await expWebmRes.json();
  const afterWebm = await waitForJobCompletion(projectId, expWData.job.id);
  const webmExport = afterWebm.exports.find((e) => e.id === expWData.exportId);
  assert.equal(webmExport.status, 'completed');
  exportedFilesToClean.push(webmExport.outputPath);

  const { stdout: probeWOut } = await spawnStreamingProcess(FFPROBE_PATH, [
    '-v', 'quiet', '-print_format', 'json', '-show_streams', '-show_format', webmExport.outputPath
  ]);
  const probeW = JSON.parse(probeWOut);
  const wStream = probeW.streams.find((s) => s.codec_type === 'video');
  assert.equal(wStream.width, 480);
  assert.equal(wStream.height, 480);

  // Create a manual clip + retrack crop + test batch export + regenerate
  const manualRes = await fetch(`${BASE_URL}/api/projects/${projectId}/clips`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ startTime: 1, endTime: 5, title: 'Manual Test Clip' })
  });
  assert.equal(manualRes.status, 201);
  const manualData = await manualRes.json();

  const retrackRes = await fetch(`${BASE_URL}/api/projects/${projectId}/clips/${manualData.clip.id}/retrack`, {
    method: 'POST'
  });
  assert.equal(retrackRes.status, 200);
  const retrackData = await retrackRes.json();
  assert.ok(retrackData.clip.cropKeyframes.length >= 1);

  const batchRes = await fetch(`${BASE_URL}/api/projects/${projectId}/export-batch`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      clipIds: [clip.id, manualData.clip.id],
      aspectRatio: '9:16',
      resolution: '480p',
      format: 'mp4',
      bitrate: '2M'
    })
  });
  assert.equal(batchRes.status, 202);
  const batchData = await batchRes.json();
  const afterBatch = await waitForJobCompletion(projectId, batchData.job.id);
  for (const eid of batchData.exportIds) {
    const row = afterBatch.exports.find((e) => e.id === eid);
    assert.equal(row.status, 'completed');
    exportedFilesToClean.push(row.outputPath);
  }

  // Test regenerate from cached signals without re-decoding source
  const regenRes = await fetch(`${BASE_URL}/api/projects/${projectId}/regenerate`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 4, highlightSensitivity: 0.75 })
  });
  assert.equal(regenRes.status, 202);
  const regenData = await regenRes.json();
  const afterRegen = await waitForJobCompletion(projectId, regenData.job.id);
  assert.ok(afterRegen.clips.length >= 1);
});

test('E2E: silent short video, portrait multi-audio video, static video, VFR video, and cancellation', async () => {
  // Silent short video
  const silentImp = await uploadFixture(path.join(FIXTURES_DIR, 'short_silent.mp4'), 'Short Silent');
  assert.equal(silentImp.status, 201);
  createdProjectIds.push(silentImp.data.project.id);
  assert.equal(silentImp.data.project.hasAudio, false);

  await fetch(`${BASE_URL}/api/projects/${silentImp.data.project.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 15 })
  });
  const silentReady = await waitForProjectReady(silentImp.data.project.id);
  assert.equal(silentReady.project.status, 'ready');
  assert.ok(silentReady.clips.length >= 1);

  // Portrait multi-audio video
  const portImp = await uploadFixture(path.join(FIXTURES_DIR, 'portrait_multitrack.mp4'), 'Portrait Multi');
  assert.equal(portImp.status, 201);
  createdProjectIds.push(portImp.data.project.id);
  assert.equal(portImp.data.project.width, 720);
  assert.equal(portImp.data.project.height, 1280);
  assert.equal(portImp.data.project.audioTracks.length, 2);

  await fetch(`${BASE_URL}/api/projects/${portImp.data.project.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ selectedAudioStream: 1, defaultClipDuration: 5 })
  });
  const portReady = await waitForProjectReady(portImp.data.project.id);
  assert.equal(portReady.project.status, 'ready');

  // Static video (very little movement)
  const staticImp = await uploadFixture(path.join(FIXTURES_DIR, 'static_calm.mp4'), 'Static Video');
  assert.equal(staticImp.status, 201);
  createdProjectIds.push(staticImp.data.project.id);
  await fetch(`${BASE_URL}/api/projects/${staticImp.data.project.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 5 })
  });
  const staticReady = await waitForProjectReady(staticImp.data.project.id);
  assert.equal(staticReady.project.status, 'ready');

  // VFR video + immediate cancellation test
  const vfrImp = await uploadFixture(path.join(FIXTURES_DIR, 'vfr_test.mkv'), 'VFR Video');
  assert.equal(vfrImp.status, 201);
  createdProjectIds.push(vfrImp.data.project.id);
  await fetch(`${BASE_URL}/api/projects/${vfrImp.data.project.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 5 })
  });
  const cancelRes = await fetch(`${BASE_URL}/api/projects/${vfrImp.data.project.id}/cancel`, { method: 'POST' });
  assert.equal(cancelRes.status, 200);
  const cancelledState = await waitForProjectReady(vfrImp.data.project.id);
  assert.ok(['cancelled', 'ready'].includes(cancelledState.project.status));

  // Frequent scene changes detection verification
  const cutsImp = await uploadFixture(path.join(FIXTURES_DIR, 'rapid_cuts.mp4'), 'Rapid Cuts');
  assert.equal(cutsImp.status, 201);
  createdProjectIds.push(cutsImp.data.project.id);
  await fetch(`${BASE_URL}/api/projects/${cutsImp.data.project.id}/analyze`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 4, frameSampleRateFps: 3 })
  });
  const cutsReady = await waitForProjectReady(cutsImp.data.project.id);
  assert.equal(cutsReady.project.status, 'ready');
  assert.ok((cutsReady.project.analysisSummary?.sceneCuts?.length || 0) >= 2, 'Expected multiple scene cuts detected');

  // Settings persistence & temp cleanup check
  const settingsRes = await fetch(`${BASE_URL}/api/settings`);
  assert.equal(settingsRes.status, 200);
  const { settings } = await settingsRes.json();

  const putSettingsRes = await fetch(`${BASE_URL}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: 45 })
  });
  assert.equal(putSettingsRes.status, 200);
  const updatedSett = await putSettingsRes.json();
  assert.equal(updatedSett.settings.defaultClipDuration, 45);

  // Restore original defaultClipDuration
  await fetch(`${BASE_URL}/api/settings`, {
    method: 'PUT',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ defaultClipDuration: settings.defaultClipDuration })
  });

  const cleanRes = await fetch(`${BASE_URL}/api/system/cleanup-temp`, { method: 'POST' });
  assert.equal(cleanRes.status, 200);
});

test('Security & URL Import: SSRF blocks local/private URLs, yt-dlp parser & direct stream download work', async () => {
  const blockedUrls = [
    'http://127.0.0.1:4177/api/system',
    'http://localhost/test.mp4',
    'http://169.254.169.254/latest/meta-data',
    'file:///C:/Windows/win.ini',
    'not-a-url'
  ];
  for (const badUrl of blockedUrls) {
    const res = await fetch(`${BASE_URL}/api/projects/import-url`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: badUrl })
    });
    assert.equal(res.status, 400, `Expected 400 SSRF block for ${badUrl}`);
  }

  const parsedProg = parseYtDlpProgressLine('[download]  64.5% of   42.10MiB at    4.20MiB/s ETA 00:04');
  assert.equal(parsedProg.percent, 64.5);
  assert.equal(parsedProg.etaText, '00:04');

  // Verify both direct video URL streaming AND yt-dlp fallback CLI execution via local HTTP server
  const sampleVideoPath = path.join(FIXTURES_DIR, 'short_silent.mp4');
  const sampleBytes = await fs.readFile(sampleVideoPath);
  const httpServer = http.createServer((req, res) => {
    if (req.url === '/page.html') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<html><head><title>Local Test Video</title></head><body><video src="/sample.mp4"></video></body></html>');
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'video/mp4',
      'Content-Length': sampleBytes.length
    });
    res.end(sampleBytes);
  });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const dlDir = path.join(FIXTURES_DIR, 'dl_test');
  const ytdlpDir = path.join(FIXTURES_DIR, 'ytdlp_test');
  await fs.mkdir(dlDir, { recursive: true });
  await fs.mkdir(ytdlpDir, { recursive: true });

  try {
    let lastPct = 0;
    const dl = await downloadVideoFromUrl(`http://127.0.0.1:${port}/sample.mp4`, dlDir, {
      allowPrivateForTest: true,
      onProgress: (pct) => { lastPct = pct; }
    });
    assert.equal(dl.filename, 'source.mp4');
    const saved = await fs.readFile(dl.filePath);
    assert.equal(saved.length, sampleBytes.length);
    assert.ok(lastPct > 0);

    const ytdl = await downloadVideoFromUrl(`http://127.0.0.1:${port}/page.html`, ytdlpDir, {
      allowPrivateForTest: true
    });
    assert.equal(ytdl.filename, 'source.mp4');
    const ytdlSaved = await fs.readFile(ytdl.filePath);
    assert.equal(ytdlSaved.length, sampleBytes.length);
  } finally {
    httpServer.close();
    await fs.rm(dlDir, { recursive: true, force: true }).catch(() => {});
    await fs.rm(ytdlpDir, { recursive: true, force: true }).catch(() => {});
  }

  // Verify yt-dlp auth argument builder
  assert.deepEqual(buildYtDlpAuthArgs({ ytdlpCookieSource: 'none' }, true), ['--no-cookies']);
  assert.deepEqual(buildYtDlpAuthArgs({ ytdlpCookieSource: 'file' }, true), ['--cookies', YTDLP_COOKIES_PATH]);
  assert.deepEqual(buildYtDlpAuthArgs({ ytdlpCookieSource: 'browser', ytdlpBrowser: 'firefox' }, false), ['--cookies-from-browser', 'firefox']);
  assert.deepEqual(buildYtDlpAuthArgs({ ytdlpCookieSource: 'browser', ytdlpBrowser: 'evil;rm' }, false), ['--no-cookies']);

  // Preserve any existing user cookies.txt and auth setting across the cookie test
  let backupCookies = null;
  try {
    backupCookies = await fs.readFile(YTDLP_COOKIES_PATH, 'utf8');
  } catch {
    backupCookies = null;
  }
  const prevSettingsRes = await fetch(`${BASE_URL}/api/settings`);
  const prevSettingsData = await prevSettingsRes.json();
  const prevCookieSource = prevSettingsData.settings?.ytdlpCookieSource || 'none';

  try {
    // Verify Netscape cookies.txt upload validation + persistence + cleanup
    const badCookieForm = new FormData();
    badCookieForm.append('cookies', new Blob(['not a valid cookie jar']), 'bad.txt');
    const badCookieRes = await fetch(`${BASE_URL}/api/system/ytdlp-cookies`, { method: 'POST', body: badCookieForm });
    assert.equal(badCookieRes.status, 400);

    const validNetscape = '# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t1893456000\tPREF\ttz=UTC\n';
    const goodCookieForm = new FormData();
    goodCookieForm.append('cookies', new Blob([validNetscape]), 'cookies.txt');
    const goodCookieRes = await fetch(`${BASE_URL}/api/system/ytdlp-cookies`, { method: 'POST', body: goodCookieForm });
    assert.equal(goodCookieRes.status, 200);
    const goodCookieData = await goodCookieRes.json();
    assert.equal(goodCookieData.ytdlpAuth.cookieSource, 'file');
    assert.equal(goodCookieData.ytdlpAuth.hasCookiesFile, true);

    // Verify JSON cookie array conversion via POST body
    const jsonCookieRes = await fetch(`${BASE_URL}/api/system/ytdlp-cookies`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        content: JSON.stringify([
          { domain: '.youtube.com', path: '/', secure: true, expirationDate: 1893456000.5, name: 'PREF', value: 'tz=UTC' },
          { domain: '.youtube.com', path: '/', secure: false, session: true, name: 'wide', value: '0' }
        ])
      })
    });
    assert.equal(jsonCookieRes.status, 200);
    const jsonNetscapeWritten = await fs.readFile(YTDLP_COOKIES_PATH, 'utf8');
    assert.ok(jsonNetscapeWritten.startsWith('# Netscape HTTP Cookie File'));
    assert.ok(jsonNetscapeWritten.includes('.youtube.com\tTRUE\t/\tTRUE\t1893456000\tPREF\ttz=UTC'));
    assert.ok(jsonNetscapeWritten.includes('.youtube.com\tTRUE\t/\tFALSE\t0\twide\t0'));

    const badBrowserRes = await fetch(`${BASE_URL}/api/settings`, {
      method: 'PUT',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ytdlpCookieSource: 'browser', ytdlpBrowser: 'invalid-browser' })
    });
    assert.equal(badBrowserRes.status, 400);

    const clearRes = await fetch(`${BASE_URL}/api/system/ytdlp-cookies`, { method: 'DELETE' });
    assert.equal(clearRes.status, 200);
    const clearedData = await clearRes.json();
    assert.equal(clearedData.ytdlpAuth.hasCookiesFile, false);
    assert.equal(clearedData.ytdlpAuth.cookieSource, 'none');
  } finally {
    if (backupCookies !== null) {
      await fs.writeFile(YTDLP_COOKIES_PATH, backupCookies, { encoding: 'utf8', mode: 0o600 });
      await fetch(`${BASE_URL}/api/settings`, {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ytdlpCookieSource: prevCookieSource })
      });
    }
  }
});

test('Unit: runVisualAnalysisWithFfmpeg detects scene cuts and motion without Python/OpenCV', async () => {
  const res = await runVisualAnalysisWithFfmpeg(path.join(FIXTURES_DIR, 'rapid_cuts.mp4'), {
    sampleFps: 2,
    duration: 6,
    width: 640,
    height: 360,
    threads: 2
  });
  assert.equal(res.type, 'result');
  assert.ok(res.sampledFrames >= 10, `Expected >= 10 sampled frames, got ${res.sampledFrames}`);
  assert.ok(res.bins.length >= 10, `Expected >= 10 bins, got ${res.bins.length}`);
  assert.ok(res.sceneCuts.length >= 2, `Expected >= 2 detected scene cuts on rapid_cuts.mp4, got ${res.sceneCuts.length}`);
  for (const bin of res.bins) {
    assert.ok(bin.motion >= 0 && bin.motion <= 1);
    assert.ok(bin.scene >= 0 && bin.scene <= 1);
    assert.ok(bin.cx >= 0 && bin.cx <= 1);
    assert.ok(bin.cy >= 0 && bin.cy <= 1);
  }
});
