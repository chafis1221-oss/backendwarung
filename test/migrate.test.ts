import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import Database from 'better-sqlite3';
import { migrateLegacyCatalog } from '../src/migrate.js';

async function createLegacySource(root: string): Promise<{ sourceDir: string; imagesDir: string }> {
  const sourceDir = path.join(root, 'legacy');
  const dbDir = path.join(sourceDir, 'db');
  const imagesDir = path.join(sourceDir, 'images');
  await fs.mkdir(dbDir, { recursive: true });
  await fs.mkdir(imagesDir, { recursive: true });

  await fs.writeFile(path.join(imagesDir, '123-abc.jpg'), Buffer.from('gambar-url-lama'));
  await fs.writeFile(path.join(imagesDir, 'local-foto.jpg'), Buffer.from('gambar-lokal'));
  await fs.writeFile(path.join(imagesDir, 'unreferenced.jpg'), Buffer.from('tidak-dipakai'));
  await fs.writeFile(path.join(imagesDir, 'archive.tar.gz'), Buffer.from('arsip'));

  const db = new Database(path.join(dbDir, 'warung.db'));
  db.exec(`
    CREATE TABLE products (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      nama TEXT NOT NULL,
      harga INTEGER NOT NULL,
      kategori TEXT DEFAULT '',
      gambar TEXT DEFAULT '',
      versi_gambar TEXT DEFAULT '',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
      updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
    );
  `);
  const insert = db.prepare(
    `INSERT INTO products (id, nama, harga, kategori, gambar, versi_gambar, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  insert.run(
    10,
    'Gula 1kg',
    15000,
    'Sembako',
    'https://backend.example.test/images/123-abc.jpg',
    '0123456789abcdef',
    '2026-07-05 10:54:14',
    '2026-07-05 11:00:00',
  );
  insert.run(
    12,
    'Kopi',
    5000,
    'Minuman',
    'local-foto.jpg',
    'hash-lama',
    '2026-07-06 01:02:03',
    '2026-07-06 04:05:06',
  );
  db.close();

  return { sourceDir, imagesDir };
}

test('Migrasi: URL gambar dinormalisasi, md5 dihitung ulang, ID & timestamp dipertahankan', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'warung-migrate-test-'));
  const targetDb = path.join(root, 'target', 'catalog.db');
  const targetImages = path.join(root, 'target', 'images');
  t.after(async () => {
    await fs.rm(root, { recursive: true, force: true });
  });

  const { sourceDir, imagesDir } = await createLegacySource(root);

  const dryRun = await migrateLegacyCatalog({
    sourceDir,
    targetDb,
    targetImages,
    dryRun: true,
  });
  assert.equal(dryRun.total, 2);
  assert.equal(dryRun.urlFixed, 1);
  assert.equal(dryRun.dryRun, true);
  assert.equal(fsSync.existsSync(targetDb), false);

  const report = await migrateLegacyCatalog({ sourceDir, targetDb, targetImages });
  assert.equal(report.total, 2);
  assert.equal(report.urlFixed, 1);
  assert.equal(report.md5Recomputed, 2);
  assert.equal(report.imagesCopied, 3);
  assert.deepEqual(report.missing, []);
  assert.deepEqual(report.ignoredFiles, ['archive.tar.gz']);

  const expectedUrlMd5 = createHash('md5')
    .update(fsSync.readFileSync(path.join(imagesDir, '123-abc.jpg')))
    .digest('hex');
  const expectedLocalMd5 = createHash('md5')
    .update(fsSync.readFileSync(path.join(imagesDir, 'local-foto.jpg')))
    .digest('hex');

  const db = new Database(targetDb, { readonly: true });
  try {
    const rows = db.prepare('SELECT * FROM products ORDER BY id ASC').all() as Array<Record<string, unknown>>;
    assert.equal(rows.length, 2);
    assert.equal(rows[0].id, 10);
    assert.equal(rows[0].nama, 'Gula 1kg');
    assert.equal(rows[0].gambar, '123-abc.jpg');
    assert.equal(rows[0].versi_gambar, expectedUrlMd5);
    assert.equal(rows[0].created_at, '2026-07-05T10:54:14.000Z');
    assert.equal(rows[0].updated_at, '2026-07-05T11:00:00.000Z');
    assert.equal(rows[1].id, 12);
    assert.equal(rows[1].gambar, 'local-foto.jpg');
    assert.equal(rows[1].versi_gambar, expectedLocalMd5);
    assert.equal(rows[1].created_at, '2026-07-06T01:02:03.000Z');

    const seq = db.prepare("SELECT seq FROM sqlite_sequence WHERE name = 'products'").get() as
      | { seq: number }
      | undefined;
    assert.equal(seq?.seq, 12);
  } finally {
    db.close();
  }

  const copied = (await fs.readdir(targetImages)).sort();
  assert.deepEqual(copied, ['123-abc.jpg', 'local-foto.jpg', 'unreferenced.jpg']);

  await assert.rejects(
    migrateLegacyCatalog({ sourceDir, targetDb, targetImages }),
    /Target DB sudah ada/,
  );

  const forced = await migrateLegacyCatalog({
    sourceDir,
    targetDb,
    targetImages,
    force: true,
  });
  assert.equal(forced.total, 2);
});
