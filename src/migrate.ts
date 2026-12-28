import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { openDatabase } from './db.js';
import { isSafeImageFilename } from './utils.js';
import { loadDotEnv } from './env.js';

export interface MigrateOptions {
  sourceDir?: string;
  sourceDb?: string;
  sourceImages?: string;
  targetDb: string;
  targetImages: string;
  dryRun?: boolean;
  force?: boolean;
  allowMissing?: boolean;
}

export interface MigrateReport {
  total: number;
  urlFixed: number;
  md5Recomputed: number;
  imagesCopied: number;
  missing: string[];
  ignoredFiles: string[];
  targetDb: string;
  targetImages: string;
  dryRun: boolean;
}

interface LegacyProductRow {
  id: number;
  nama: string;
  harga: number;
  kategori: string | null;
  gambar: string | null;
  versi_gambar: string | null;
  created_at: string | null;
  updated_at: string | null;
}

interface PreparedProduct {
  id: number;
  nama: string;
  harga: number;
  kategori: string;
  gambar: string;
  versi_gambar: string;
  created_at: string;
  updated_at: string;
}

function parseLegacyTimestamp(raw: string | null, field: string, id: number): string {
  if (!raw || raw.trim() === '') {
    throw new Error(`Timestamp kosong (${field}) untuk id=${id}`);
  }
  const value = raw.trim();
  const legacyMatch = /^(\d{4}-\d{2}-\d{2})[ T](\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?)$/.exec(value);
  if (legacyMatch) {
    const datePart = legacyMatch[1];
    const timePart = legacyMatch[2];
    const withFraction = timePart.includes('.') ? timePart : `${timePart}.000`;
    const iso = `${datePart}T${withFraction}Z`;
    if (Number.isFinite(Date.parse(iso))) return new Date(iso).toISOString();
  }
  if (Number.isFinite(Date.parse(value))) {
    return new Date(value).toISOString();
  }
  throw new Error(`Timestamp tidak valid (${field})=${raw} untuk id=${id}`);
}

function extractGambarBasename(raw: string): { basename: string; wasUrl: boolean } {
  const value = raw.trim();
  if (value === '') return { basename: '', wasUrl: false };
  if (/^https?:\/\//i.test(value)) {
    try {
      const url = new URL(value);
      const segments = url.pathname.split('/').filter(Boolean);
      const last = segments.length > 0 ? segments[segments.length - 1] : '';
      return { basename: decodeURIComponent(last), wasUrl: true };
    } catch {
      throw new Error(`URL gambar tidak valid: ${raw}`);
    }
  }
  const segments = value.split(/[\\/]/).filter(Boolean);
  return { basename: segments.length > 0 ? segments[segments.length - 1] : value, wasUrl: false };
}

function md5File(filePath: string): string {
  const data = fs.readFileSync(filePath);
  return createHash('md5').update(data).digest('hex');
}

export async function migrateLegacyCatalog(options: MigrateOptions): Promise<MigrateReport> {
  const sourceDir = path.resolve(options.sourceDir ?? '/home/warung-app');
  const sourceDb = path.resolve(options.sourceDb ?? path.join(sourceDir, 'db', 'warung.db'));
  const sourceImages = path.resolve(options.sourceImages ?? path.join(sourceDir, 'images'));
  const targetDb = path.resolve(options.targetDb);
  const targetImages = path.resolve(options.targetImages);
  const dryRun = options.dryRun === true;

  if (!fs.existsSync(sourceDb)) {
    throw new Error(`Database sumber tidak ditemukan: ${sourceDb}`);
  }
  if (!fs.existsSync(sourceImages) || !fs.statSync(sourceImages).isDirectory()) {
    throw new Error(`Folder gambar sumber tidak ditemukan: ${sourceImages}`);
  }

  const legacyDb = new Database(sourceDb, { readonly: true });
  let legacyRows: LegacyProductRow[];
  try {
    legacyRows = legacyDb
      .prepare(
        `SELECT id, nama, harga, kategori, gambar, versi_gambar, created_at, updated_at
         FROM products ORDER BY id ASC`,
      )
      .all() as LegacyProductRow[];
  } finally {
    legacyDb.close();
  }

  const ignoredFiles: string[] = [];
  const validSourceImages = new Set<string>();
  for (const entry of fs.readdirSync(sourceImages, { withFileTypes: true })) {
    if (!entry.isFile()) {
      if (entry.isDirectory()) ignoredFiles.push(`${entry.name}/`);
      continue;
    }
    if (isSafeImageFilename(entry.name)) {
      validSourceImages.add(entry.name);
    } else {
      ignoredFiles.push(entry.name);
    }
  }

  const seenNames = new Map<string, number>();
  const duplicates: string[] = [];
  const missing: string[] = [];
  const hashCache = new Map<string, string>();
  const prepared: PreparedProduct[] = [];
  let urlFixed = 0;
  let md5Recomputed = 0;

  for (const row of legacyRows) {
    const id = Number(row.id);
    const nama = (row.nama ?? '').trim();
    const harga = Number(row.harga);
    const kategori = (row.kategori ?? '').trim();

    if (nama === '') throw new Error(`Nama kosong untuk id=${id}`);
    if (!Number.isInteger(harga) || harga <= 0) {
      throw new Error(`Harga tidak valid untuk id=${id}: ${row.harga}`);
    }

    const nameKey = nama.toLowerCase();
    if (seenNames.has(nameKey)) {
      duplicates.push(`${nama} (id ${seenNames.get(nameKey)}, ${id})`);
      continue;
    }
    seenNames.set(nameKey, id);

    const rawGambar = (row.gambar ?? '').trim();
    const extracted = extractGambarBasename(rawGambar);
    let gambar = extracted.basename;
    let versiGambar = '';

    if (extracted.wasUrl) urlFixed += 1;

    if (gambar !== '') {
      if (!isSafeImageFilename(gambar)) {
        throw new Error(`Nama file gambar tidak aman untuk id=${id}: ${gambar}`);
      }
      if (!validSourceImages.has(gambar)) {
        missing.push(`${id}:${nama} -> ${gambar}`);
        if (options.allowMissing !== true) {
          continue;
        }
        gambar = '';
      } else {
        let hash = hashCache.get(gambar);
        if (!hash) {
          hash = md5File(path.join(sourceImages, gambar));
          hashCache.set(gambar, hash);
        }
        versiGambar = hash;
        md5Recomputed += 1;
      }
    }

    prepared.push({
      id,
      nama,
      harga,
      kategori,
      gambar,
      versi_gambar: versiGambar,
      created_at: parseLegacyTimestamp(row.created_at, 'created_at', id),
      updated_at: parseLegacyTimestamp(row.updated_at, 'updated_at', id),
    });
  }

  if (duplicates.length > 0) {
    throw new Error(`Nama produk duplikat: ${duplicates.join('; ')}`);
  }
  if (missing.length > 0 && options.allowMissing !== true) {
    throw new Error(`Gambar tidak ditemukan di ${sourceImages}:\n${missing.join('\n')}`);
  }

  let imagesCopied = 0;
  if (!dryRun) {
    if (fs.existsSync(targetDb) && options.force !== true) {
      throw new Error(`Target DB sudah ada: ${targetDb} (gunakan --force untuk menimpa)`);
    }
    fs.mkdirSync(path.dirname(targetDb), { recursive: true });
    fs.mkdirSync(targetImages, { recursive: true });

    if (path.resolve(sourceImages) !== targetImages) {
      for (const filename of validSourceImages) {
        const from = path.join(sourceImages, filename);
        const to = path.join(targetImages, filename);
        fs.copyFileSync(from, to);
        imagesCopied += 1;
      }
    }

    for (const suffix of ['', '-wal', '-shm']) {
      const file = `${targetDb}${suffix}`;
      if (fs.existsSync(file)) fs.rmSync(file);
    }

    const db = openDatabase(targetDb);
    try {
      const insert = db.prepare(
        `INSERT INTO products (id, nama, harga, kategori, gambar, versi_gambar, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const run = db.transaction(() => {
        for (const product of prepared) {
          insert.run(
            product.id,
            product.nama,
            product.harga,
            product.kategori,
            product.gambar,
            product.versi_gambar,
            product.created_at,
            product.updated_at,
          );
        }
        db.prepare("UPDATE app_meta SET value = '1' WHERE key = 'revision'").run();
        const maxId = prepared.reduce((max, product) => Math.max(max, product.id), 0);
        db.prepare(
          "UPDATE sqlite_sequence SET seq = ? WHERE name = 'products' AND seq < ?",
        ).run(maxId, maxId);
      });
      run();
      const verify = db.prepare('SELECT COUNT(*) AS total FROM products').get() as { total: number };
      if (verify.total !== prepared.length) {
        throw new Error(`Verifikasi gagal: target berisi ${verify.total}, seharusnya ${prepared.length}`);
      }
    } finally {
      db.close();
    }
  }

  return {
    total: prepared.length,
    urlFixed,
    md5Recomputed,
    imagesCopied,
    missing,
    ignoredFiles,
    targetDb,
    targetImages,
    dryRun,
  };
}

function argValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index === -1) return undefined;
  return args[index + 1];
}

async function runCli(): Promise<void> {
  loadDotEnv();
  const args = process.argv.slice(2);
  const sourceDir = argValue(args, '--source') ?? process.env.SOURCE_DIR ?? '/home/warung-app';
  const targetDb =
    argValue(args, '--target-db') ??
    process.env.TARGET_DB ??
    process.env.DATABASE_PATH ??
    path.resolve(process.cwd(), 'data', 'catalog.db');
  const targetImages =
    argValue(args, '--target-images') ??
    process.env.TARGET_IMAGES ??
    process.env.IMAGES_DIR ??
    path.resolve(process.cwd(), 'data', 'images');

  const report = await migrateLegacyCatalog({
    sourceDir,
    sourceDb: argValue(args, '--source-db'),
    sourceImages: argValue(args, '--source-images'),
    targetDb,
    targetImages,
    dryRun: args.includes('--dry-run'),
    force: args.includes('--force'),
    allowMissing: args.includes('--allow-missing'),
  });

  console.log(JSON.stringify(report, null, 2));
}

const isMain =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);

if (isMain) {
  runCli().catch((error: unknown) => {
    console.error('Migrasi gagal:', error instanceof Error ? error.message : error);
    process.exit(1);
  });
}
