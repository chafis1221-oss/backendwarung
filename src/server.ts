import { loadDotEnv } from './env.js';
import { loadConfig } from './config.js';
import { buildApp } from './app.js';

loadDotEnv();
const config = loadConfig();
const app = await buildApp({ config });

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  app.log.info({ signal }, 'shutting down');
  try {
    await app.close();
    process.exit(0);
  } catch (error) {
    app.log.error(error, 'gagal shutdown');
    process.exit(1);
  }
}

process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));

try {
  await app.listen({ port: config.port, host: config.host });
  app.log.info(
    `warung-catalog listening on http://${config.host}:${config.port} (db=${config.databasePath}, images=${config.imagesDir})`,
  );
} catch (error) {
  app.log.error(error, 'gagal start server');
  process.exit(1);
}
