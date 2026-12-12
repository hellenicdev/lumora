import './instrument.js';
import * as Sentry from '@sentry/node';
import http from 'http';
import express from 'express';
import helmet from 'helmet';
import cors from 'cors';
import compression from 'compression';
import cookieParser from 'cookie-parser';
import config, { isAllowedOrigin } from './config/index.js';
import { connectDatabase } from './database/index.js';
import { logger } from './utils/logger.js';
import { initializeSocket } from './socket/index.js';
import { apiLimiter } from './middlewares/rateLimiter.js';
import { ensureIndexes } from './config/indexes.js';
import { getQueue } from './jobs/queue.js';
import { processImport } from './services/importService.js';
import routes from './routes/index.js';
import { requireAllowedOrigin } from './middlewares/csrf.js';

const app = express();
app.set('trust proxy', 1);
const server = http.createServer(app);

app.use(helmet());
const corsOrigin = (origin, cb) => {
  if (!origin) return cb(null, true);
  cb(null, isAllowedOrigin(origin));
};

app.use(cors({ origin: corsOrigin, credentials: true }));
app.use(compression());
app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ extended: false, limit: '100kb' }));
// Express 5 leaves req.body undefined when no parser runs. Handlers and
// validate() read fields off an object, which is what Express 4 provided.
app.use((req, _res, next) => {
  if (req.body === undefined) req.body = {};
  next();
});
app.use(cookieParser());
app.use(requireAllowedOrigin);

app.use('/api', (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  next();
});
app.use('/api', apiLimiter);
app.use('/api', routes);

app.get('/health', (_req, res) => {
  res.json({ status: 'ok', timestamp: new Date().toISOString() });
});

if (config.nodeEnv !== 'production') {
  app.get('/debug-sentry', function mainHandler(_req, res) {
    // Send a log before throwing the error
    Sentry.logger.info('User triggered test error', {
      action: 'test_error_endpoint',
    });
    // Send a test metric before throwing the error
    Sentry.metrics.count('test_counter', 1);
    throw new Error('My first Sentry error!');
  });
}

app.use((_req, res) => {
  res.status(404).json({ success: false, error: 'Not found' });
});

Sentry.setupExpressErrorHandler(app);

// Optional fallthrough error handler
app.use((err, _req, res, _next) => {
  logger.error('Unhandled error', { error: err.message, stack: config.nodeEnv === 'development' ? err.stack : undefined });
  res.status(500).json({
    success: false,
    error: config.nodeEnv === 'development' ? err.message : 'Internal server error',
  });
});

async function start() {
  await connectDatabase();
  await ensureIndexes();
  initializeSocket(server);

  const importQueue = getQueue('repository-import');
  importQueue.process(async (job) => {
    await processImport(job);
  });

  server.listen(config.port, () => {
    logger.info(`Lumora API running on port ${config.port}`);
  });
}

start().catch((err) => {
  logger.error('Failed to start server', { error: err.message });
  process.exit(1);
});

export default app;
