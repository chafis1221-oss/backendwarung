import path from 'node:path';

export interface AppConfig {
  port: number;
  host: string;
  logLevel: string;
  databasePath: string;
  imagesDir: string;
  tmpDir: string;
  corsOrigin: string;
  trustProxy: boolean;
  rateLimitMax: number;
  rateLimitWindow: string;
  maxUploadBytes: number;
  imageSize: number;
  imageQuality: number;
  maxPixels: number;
  maxPageLimit: number;
}

interface IntEnvOptions {
  name: string;
  min: number;
  max: number;
}

function parseIntEnv(value: string | undefined, fallback: number, options?: IntEnvOptions): number {
  if (value === undefined || value.trim() === '') return fallback;
  const raw = value.trim();
  if (!/^-?\d+$/.test(raw)) {
    throw new Error(`${options?.name ?? 'Nilai konfigurasi'} harus berupa angka bulat`);
  }
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed)) {
    throw new Error(`${options?.name ?? 'Nilai konfigurasi'} di luar jangkauan`);
  }
  if (options && (parsed < options.min || parsed > options.max)) {
    throw new Error(
      `${options.name} harus di antara ${options.min} dan ${options.max} (didapat ${parsed})`,
    );
  }
  return parsed;
}

function parseBoolEnv(value: string | undefined, fallback: boolean): boolean {
  if (value === undefined || value.trim() === '') return fallback;
  return ['1', 'true', 'yes', 'on'].includes(value.trim().toLowerCase());
}

function resolveFromCwd(value: string | undefined, fallback: string, cwd: string): string {
  const target = value && value.trim() !== '' ? value : fallback;
  return path.resolve(cwd, target);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env, cwd: string = process.cwd()): AppConfig {
  return {
    port: parseIntEnv(env.PORT, 8089, { name: 'PORT', min: 0, max: 65535 }),
    host: env.HOST && env.HOST.trim() !== '' ? env.HOST.trim() : '127.0.0.1',
    logLevel: env.LOG_LEVEL && env.LOG_LEVEL.trim() !== '' ? env.LOG_LEVEL.trim() : 'info',
    databasePath: resolveFromCwd(env.DATABASE_PATH, path.join('data', 'catalog.db'), cwd),
    imagesDir: resolveFromCwd(env.IMAGES_DIR, path.join('data', 'images'), cwd),
    tmpDir: resolveFromCwd(env.TMPDIR, path.join('data', 'tmp'), cwd),
    corsOrigin: env.CORS_ORIGIN && env.CORS_ORIGIN.trim() !== '' ? env.CORS_ORIGIN.trim() : '*',
    trustProxy: parseBoolEnv(env.TRUST_PROXY, false),
    rateLimitMax: parseIntEnv(env.RATE_LIMIT_MAX, 600, {
      name: 'RATE_LIMIT_MAX',
      min: 1,
      max: 1_000_000,
    }),
    rateLimitWindow: env.RATE_LIMIT_WINDOW && env.RATE_LIMIT_WINDOW.trim() !== ''
      ? env.RATE_LIMIT_WINDOW.trim()
      : '1 minute',
    maxUploadBytes: parseIntEnv(env.MAX_UPLOAD_BYTES, 5 * 1024 * 1024, {
      name: 'MAX_UPLOAD_BYTES',
      min: 1024,
      max: 100 * 1024 * 1024,
    }),
    imageSize: parseIntEnv(env.IMAGE_SIZE, 300, { name: 'IMAGE_SIZE', min: 16, max: 4096 }),
    imageQuality: parseIntEnv(env.IMAGE_QUALITY, 75, {
      name: 'IMAGE_QUALITY',
      min: 1,
      max: 100,
    }),
    maxPixels: parseIntEnv(env.MAX_PIXELS, 40_000_000, {
      name: 'MAX_PIXELS',
      min: 10_000,
      max: 100_000_000,
    }),
    maxPageLimit: parseIntEnv(env.MAX_PAGE_LIMIT, 1000, {
      name: 'MAX_PAGE_LIMIT',
      min: 1,
      max: 10_000,
    }),
  };
}

export { resolveFromCwd };
