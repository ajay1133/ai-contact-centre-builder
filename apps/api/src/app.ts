import cors from 'cors';
import express, { type NextFunction, type Request, type Response } from 'express';
import { env } from './config/env.js';
import { awsRouter } from './routes/awsRoutes.js';
import { chatRouter } from './routes/chatRoutes.js';
import { manageRouter } from './routes/manage.js';
import { provisionRouter } from './routes/provisionRoutes.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');

  app.use(cors({ origin: env.CORS_ORIGINS }));
  app.use(express.json({ limit: '100kb' }));

  app.get('/api/health', (_req: Request, res: Response) => {
    res.status(200).json({ status: 'ok' });
  });

  app.use('/api/aws', awsRouter);
  app.use('/api/chat', chatRouter);
  app.use('/api/provision', provisionRouter);
  app.use('/api/manage', manageRouter);

  app.use((_req: Request, res: Response) => {
    res.status(404).json({ code: 'NOT_FOUND' });
  });

  app.use((err: unknown, _req: Request, res: Response, _next: NextFunction) => {
    const status =
      typeof err === 'object' && err !== null && 'status' in err && typeof err.status === 'number'
        ? err.status
        : 500;

    if (status >= 500) {
      console.error('Unhandled error:', err);
      res.status(500).json({ code: 'INTERNAL_ERROR' });
      return;
    }

    res.status(status).json({ code: 'BAD_REQUEST' });
  });

  return app;
}
