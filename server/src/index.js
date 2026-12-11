import fs from 'node:fs';
import path from 'node:path';
import express from 'express';
import { HOST, PORT, WORKSPACE_ROOT } from './config/index.js';
import { getDb } from './database/db.js';
import { detectSystemCapabilities } from './processors/videoProcessor.js';
import apiRouter from './routes/api.js';
import healthRouter from './routes/health.js';
import { ensureStorageRoots, isAllowedOrigin } from './utils/paths.js';

async function bootstrap() {
  await ensureStorageRoots();
  getDb();

  const app = express();
  app.disable('x-powered-by');
  app.set('trust proxy', 1);
  app.use(express.json({ limit: '2mb' }));

  app.use('/health', healthRouter);
  app.use('/api/health', healthRouter);

  // Same-origin / localhost / allowlisted-origin safety check for API requests
  app.use('/api', (req, res, next) => {
    const origin = req.headers.origin;
    if (!isAllowedOrigin(origin, req.get('host'))) {
      return res.status(403).json({ error: 'Cross-origin access blocked.' });
    }
    next();
  });

  app.use('/api', apiRouter);

  // Serve built client in production mode
  const clientDist = path.join(WORKSPACE_ROOT, 'client', 'dist');
  if (fs.existsSync(clientDist)) {
    app.use(express.static(clientDist, { dotfiles: 'allow' }));
    app.get(/^(?!\/(?:api|health)(?:\/|$)).*/, (req, res) => {
      res.sendFile(path.join(clientDist, 'index.html'), { dotfiles: 'allow' });
    });
  }

  app.use((err, req, res, next) => {
    const status = err.statusCode || 500;
    res.status(status).json({ error: err.message || 'Internal server error' });
  });

  app.listen(PORT, HOST, async () => {
    console.log(`[local-clipper] Server listening on http://${HOST}:${PORT}`);
    const caps = await detectSystemCapabilities(false, { waitForOptional: true });
    console.log(
      `[local-clipper] Capabilities: ffmpeg=${caps.ffmpegOk}, ffprobe=${caps.ffprobeOk}, opencv=${caps.opencvVersion || 'none'}, hwEncoders=[${caps.hwEncoders.join(',')}]`
    );
  });
}

bootstrap().catch((err) => {
  console.error('[local-clipper] Fatal startup error:', err);
  process.exit(1);
});
