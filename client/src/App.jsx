import React, { useCallback, useEffect, useState } from 'react';
import {
  Activity,
  Film,
  FolderKanban,
  LayoutGrid,
  Scissors,
  Settings as SettingsIcon,
  Upload
} from 'lucide-react';
import AnalysisPage from './pages/AnalysisPage.jsx';
import DashboardPage from './pages/DashboardPage.jsx';
import EditorPage from './pages/EditorPage.jsx';
import ImportPage from './pages/ImportPage.jsx';
import ResultsPage from './pages/ResultsPage.jsx';
import SettingsPage from './pages/SettingsPage.jsx';
import { api } from './services/api.js';
import { formatTime } from './utils/format.js';

export default function App() {
  const [route, setRoute] = useState('dashboard');
  const [systemInfo, setSystemInfo] = useState(null);
  const [settings, setSettings] = useState({});
  const [projects, setProjects] = useState([]);
  const [allExports, setAllExports] = useState([]);

  const [activeProject, setActiveProject] = useState(null);
  const [clips, setClips] = useState([]);
  const [projectExports, setProjectExports] = useState([]);
  const [activeJob, setActiveJob] = useState(null);
  const [selectedClipId, setSelectedClipId] = useState(null);

  const loadBootstrap = useCallback(async () => {
    try {
      const [sys, sett, projRes, expRes] = await Promise.all([
        api.getSystem(),
        api.getSettings(),
        api.listProjects(),
        api.listExports()
      ]);
      setSystemInfo(sys);
      setSettings(sett.settings || {});
      setProjects(projRes.projects || []);
      setAllExports(expRes.exports || []);
    } catch {
      // ignore initial transient errors
    }
  }, []);

  const loadProjectDetail = useCallback(async (projectId) => {
    if (!projectId) return;
    try {
      const res = await api.getProject(projectId);
      setActiveProject(res.project);
      setClips(res.clips || []);
      setProjectExports(res.exports || []);
      setActiveJob(res.activeJob || res.recentJobs?.[0] || null);
      if (res.clips?.length && !res.clips.some((c) => c.id === selectedClipId)) {
        setSelectedClipId(res.clips[0].id);
      }
    } catch {
      // project deleted or unavailable
    }
  }, [selectedClipId]);

  useEffect(() => {
    loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (!systemInfo?.capabilities?.probingOptional) return undefined;
    let active = true;
    const interval = setInterval(async () => {
      try {
        const sys = await api.getSystem();
        if (active) setSystemInfo(sys);
        if (!sys?.capabilities?.probingOptional) clearInterval(interval);
      } catch {
        // ignore transient refresh error
      }
    }, 3000);
    return () => {
      active = false;
      clearInterval(interval);
    };
  }, [systemInfo?.capabilities?.probingOptional]);

  // Subscribe to SSE updates for active project
  useEffect(() => {
    if (!activeProject?.id) return undefined;
    const es = new EventSource(`/api/projects/${activeProject.id}/events`);

    es.addEventListener('job', (ev) => {
      const job = JSON.parse(ev.data);
      setActiveJob(job);
      if (job.status === 'completed' || job.status === 'failed' || job.status === 'cancelled') {
        loadProjectDetail(activeProject.id);
        loadBootstrap();
      }
    });

    es.addEventListener('project', (ev) => {
      const proj = JSON.parse(ev.data);
      setActiveProject(proj);
      if (proj.status === 'ready' || proj.status === 'imported') {
        loadProjectDetail(proj.id);
      }
    });

    es.addEventListener('clips', (ev) => {
      const nextClips = JSON.parse(ev.data);
      setClips(nextClips);
      if (nextClips.length > 0) setSelectedClipId(nextClips[0].id);
    });

    es.addEventListener('export', (ev) => {
      const exp = JSON.parse(ev.data);
      setProjectExports((prev) => [exp, ...prev.filter((item) => item.id !== exp.id)]);
      setAllExports((prev) => [exp, ...prev.filter((item) => item.id !== exp.id)]);
    });

    return () => es.close();
  }, [activeProject?.id, loadBootstrap, loadProjectDetail]);

  const handleOpenProject = async (proj, targetRoute = 'results') => {
    await loadProjectDetail(proj.id);
    setRoute(targetRoute);
  };

  const handleDeleteProject = async (projectId) => {
    await api.deleteProject(projectId);
    if (activeProject?.id === projectId) {
      setActiveProject(null);
      setClips([]);
      setActiveJob(null);
      setRoute('dashboard');
    }
    loadBootstrap();
  };

  const handleProjectImported = (project) => {
    setActiveProject(project);
    setClips([]);
    setActiveJob(null);
    loadBootstrap();
  };

  const handleUrlImportStarted = (project, job) => {
    setActiveProject(project);
    setClips([]);
    setActiveJob(job);
    setRoute('analysis');
    loadBootstrap();
  };

  const handleAnalysisStarted = (job) => {
    setActiveJob(job);
    setRoute('analysis');
  };

  const handleCancelJob = async () => {
    if (!activeProject) return;
    await api.cancelProjectJobs(activeProject.id);
    loadProjectDetail(activeProject.id);
  };

  const handleRetryAnalysis = async () => {
    if (!activeProject) return;
    const res = await api.startAnalysis(activeProject.id, {});
    setActiveJob(res.job);
    setRoute('analysis');
  };

  const navItems = [
    { id: 'dashboard', label: 'Dashboard', icon: FolderKanban, disabled: false },
    { id: 'import', label: 'Import Video', icon: Upload, disabled: false },
    { id: 'analysis', label: 'Analysis', icon: Activity, disabled: !activeProject },
    { id: 'results', label: 'Results', icon: LayoutGrid, disabled: !activeProject },
    { id: 'editor', label: 'Editor', icon: Scissors, disabled: !activeProject },
    { id: 'settings', label: 'Settings', icon: SettingsIcon, disabled: false }
  ];

  const caps = systemInfo?.capabilities || {};

  return (
    <div className="studio-shell">
      <aside className="studio-sidebar">
        <div className="brand-header">
          <div className="brand-mark">
            <Film size={16} />
          </div>
          <div>
            <div className="brand-title">CutGrid</div>
            <div className="brand-sub">Local AI-Free Clipper</div>
          </div>
        </div>

        <nav className="nav-list">
          {navItems.map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                className={`nav-item ${route === item.id ? 'active' : ''}`}
                disabled={item.disabled}
                onClick={() => setRoute(item.id)}
              >
                <Icon size={16} />
                <span>{item.label}</span>
              </button>
            );
          })}
        </nav>

        <div className="sidebar-section">
          <div style={{ fontSize: 11, color: 'var(--text-muted)', textTransform: 'uppercase', letterSpacing: '0.05em', paddingLeft: 4 }}>
            Local Engines
          </div>
          <div className="engine-row">
            <span>FFmpeg / FFprobe</span>
            <span className={`dot ${caps.ffmpegOk && caps.ffprobeOk ? 'ok' : 'err'}`} />
          </div>
          <div className="engine-row">
            <span>{caps.pythonOk ? `OpenCV ${caps.opencvVersion || ''}` : (caps.ffmpegOk ? 'FFmpeg Visual' : 'Visual Offline')}</span>
            <span className={`dot ${caps.pythonOk ? 'ok' : (caps.ffmpegOk ? 'warn' : 'err')}`} />
          </div>
          <div className="engine-row">
            <span>{caps.preferredHwEncoder || 'CPU libx264'}</span>
            <span className={`dot ${caps.preferredHwEncoder ? 'ok' : 'warn'}`} />
          </div>
          <div className="engine-row">
            <span>yt-dlp Link Import</span>
            <span className={`dot ${caps.ytdlpOk ? 'ok' : 'warn'}`} />
          </div>
        </div>
      </aside>

      <div className="studio-main">
        <header className="topbar">
          <div className="topbar-project">
            {activeProject ? (
              <>
                <span className="topbar-title">{activeProject.name}</span>
                <span className="badge mono">
                  {activeProject.width}×{activeProject.height} · {formatTime(activeProject.duration, false)}
                </span>
                <span className={`badge ${activeProject.status === 'ready' ? 'badge-ok' : activeProject.status === 'analyzing' ? 'badge-accent' : ''}`}>
                  {activeProject.status}
                </span>
              </>
            ) : (
              <span className="topbar-title" style={{ color: 'var(--text-secondary)' }}>
                No active project selected
              </span>
            )}
          </div>

          <div className="topbar-meta">
            {activeJob && (activeJob.status === 'running' || activeJob.status === 'queued') && (
              <button
                type="button"
                className="badge badge-accent"
                style={{ cursor: 'pointer' }}
                onClick={() => setRoute('analysis')}
              >
                {activeJob.stage} ({Math.round(activeJob.progress || 0)}%)
              </button>
            )}
            <span className="mono">100% Local · Offline Ready</span>
          </div>
        </header>

        <main className={route === 'editor' ? 'content-full' : 'content-scroll'}>
          {route === 'dashboard' && (
            <DashboardPage
              projects={projects}
              exportsList={allExports}
              onNavigate={setRoute}
              onOpenProject={handleOpenProject}
              onDeleteProject={handleDeleteProject}
            />
          )}

          {route === 'import' && (
            <ImportPage
              activeProject={activeProject}
              settings={settings}
              ytdlpAuth={systemInfo?.ytdlpAuth}
              onAuthUpdated={(nextAuth, nextSettings) => {
                setSystemInfo((prev) => (prev ? { ...prev, ytdlpAuth: nextAuth } : prev));
                if (nextSettings) setSettings(nextSettings);
              }}
              onProjectImported={handleProjectImported}
              onUrlImportStarted={handleUrlImportStarted}
              onAnalysisStarted={handleAnalysisStarted}
            />
          )}

          {route === 'analysis' && (
            <AnalysisPage
              project={activeProject}
              clips={clips}
              activeJob={activeJob}
              onCancel={handleCancelJob}
              onRetry={handleRetryAnalysis}
              onGoToResults={() => setRoute('results')}
              onOpenEditor={(clipId) => {
                setSelectedClipId(clipId);
                setRoute('editor');
              }}
            />
          )}

          {route === 'results' && (
            <ResultsPage
              project={activeProject}
              clips={clips}
              exportsList={projectExports}
              settings={settings}
              capabilities={caps}
              activeJob={activeJob}
              onOpenEditor={(clipId) => {
                setSelectedClipId(clipId);
                setRoute('editor');
              }}
              onClipDeleted={(clipId) => {
                setClips((prev) => prev.filter((c) => c.id !== clipId));
                loadBootstrap();
              }}
              onRefreshProject={() => loadProjectDetail(activeProject?.id)}
            />
          )}

          {route === 'editor' && (
            <EditorPage
              project={activeProject}
              clips={clips}
              selectedClipId={selectedClipId}
              onSelectClip={setSelectedClipId}
              onClipUpdated={(updated) => {
                setClips((prev) => prev.map((c) => (c.id === updated.id ? updated : c)));
              }}
              onClipCreated={(created) => {
                setClips((prev) => [created, ...prev]);
                loadBootstrap();
              }}
              onClipDeleted={(clipId) => {
                const remaining = clips.filter((c) => c.id !== clipId);
                setClips(remaining);
                setSelectedClipId(remaining[0]?.id || null);
                loadBootstrap();
              }}
              settings={settings}
              capabilities={caps}
              activeJob={activeJob}
              exportsList={projectExports}
            />
          )}

          {route === 'settings' && (
            <SettingsPage
              systemInfo={systemInfo}
              onRefreshSystem={loadBootstrap}
              onSettingsUpdated={(next) => setSettings(next)}
            />
          )}
        </main>
      </div>
    </div>
  );
}
