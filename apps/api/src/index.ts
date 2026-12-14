import type { Server } from 'node:http';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { startProvisioningWorker, stopProvisioningWorker } from './workers/provisioningWorker.js';

const app = createApp();

const server: Server = app.listen(env.PORT, () => {
  console.log(`API listening on http://localhost:${env.PORT}`);
  startProvisioningWorker();
});

let shuttingDown = false;

async function shutdown(signal: NodeJS.Signals): Promise<void> {
  if (shuttingDown) return;
  shuttingDown = true;
  console.log(`Received ${signal}, shutting down`);
  server.close();
  await stopProvisioningWorker();
  process.exit(0);
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
