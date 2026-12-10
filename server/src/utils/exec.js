import { spawn } from 'node:child_process';

function killProcessTree(child) {
  if (!child || child.killed || child.exitCode !== null) return;
  if (process.platform === 'win32' && child.pid) {
    try {
      spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore'
      });
    } catch {
      child.kill('SIGKILL');
    }
  } else {
    child.kill('SIGKILL');
  }
}

export function spawnStreamingProcess(command, args, options = {}) {
  const {
    cwd,
    timeoutMs = 30 * 60 * 1000,
    signal,
    onStdoutLine,
    onStderrLine,
    onStdoutChunk,
    maxStdoutChars = 4 * 1024 * 1024,
    maxStderrChars = 16000
  } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      const err = new Error('Process cancelled');
      err.name = 'AbortError';
      return reject(err);
    }

    const child = spawn(command, args, {
      cwd,
      env: { ...process.env, PYTHONUTF8: '1', PYTHONIOENCODING: 'utf-8' },
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe']
    });

    let stdoutTail = '';
    let stderrTail = '';
    let stdoutLineBuf = '';
    let stderrLineBuf = '';
    let settled = false;
    let timedOut = false;

    const timer = timeoutMs > 0
      ? setTimeout(() => {
          timedOut = true;
          killProcessTree(child);
        }, timeoutMs)
      : null;

    const onAbort = () => {
      killProcessTree(child);
    };

    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const cleanup = () => {
      if (timer) clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    child.stdout.on('data', (chunk) => {
      if (onStdoutChunk) {
        onStdoutChunk(chunk);
      }
      if (onStdoutLine) {
        stdoutLineBuf += chunk.toString('utf8');
        const lines = stdoutLineBuf.split(/\r?\n/);
        stdoutLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.length > 0) onStdoutLine(line);
        }
      } else {
        stdoutTail = (stdoutTail + chunk.toString('utf8')).slice(-maxStdoutChars);
      }
    });

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8');
      stderrTail = (stderrTail + text).slice(-maxStderrChars);
      if (onStderrLine) {
        stderrLineBuf += text;
        const lines = stderrLineBuf.split(/\r?\n/);
        stderrLineBuf = lines.pop() ?? '';
        for (const line of lines) {
          if (line.length > 0) onStderrLine(line);
        }
      }
    });

    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });

    child.on('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();

      if (onStdoutLine && stdoutLineBuf.trim()) onStdoutLine(stdoutLineBuf.trim());
      if (onStderrLine && stderrLineBuf.trim()) onStderrLine(stderrLineBuf.trim());

      if (signal?.aborted) {
        const err = new Error('Processing cancelled by user');
        err.name = 'AbortError';
        return reject(err);
      }

      if (timedOut) {
        const err = new Error(`Command "${command}" timed out after ${Math.round(timeoutMs / 1000)}s`);
        err.code = 'ETIMEDOUT';
        return reject(err);
      }

      if (code !== 0) {
        const err = new Error(`${command} exited with code ${code}: ${stderrTail.slice(-1200).trim()}`);
        err.exitCode = code;
        err.stderr = stderrTail;
        return reject(err);
      }

      resolve({ code, stdout: stdoutTail, stderr: stderrTail });
    });
  });
}
