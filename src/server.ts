import mongoose from 'mongoose';
import { createApp } from './app.js';
import { env } from './config/env.js';
import { JOBS, startJobs } from './jobs/index.js';
import { logger } from './lib/logger.js';
import { prepareOrganizations } from './services/orgs.js';

await mongoose.connect(env.MONGODB_URI);
await prepareOrganizations();
const stopJobs = env.JOBS_ENABLED ? startJobs(JOBS) : async () => {};
const server = createApp().listen(env.PORT, () => logger.info({ msg: 'api listening', port: env.PORT }));

const shutdown = (sig: string) => {
  logger.info({ msg: 'shutting down', sig });
  server.close(async () => { await stopJobs(); await mongoose.disconnect(); process.exit(0); });
  setTimeout(() => process.exit(1), 10_000).unref();
};
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('SIGTERM', () => shutdown('SIGTERM'));
