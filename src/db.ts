import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';

export type DB = Database.Database;

const statementCache = new WeakMap<DB, Map<string, Database.Statement<unknown[]>>>();

function prepare(db: DB, sql: string): Database.Statement<unknown[]> {
  let cache = statementCache.get(db);
  if (!cache) {
    cache = new Map();
    statementCache.set(db, cache);
  }
  let statement = cache.get(sql);
  if (!statement) {
    statement = (db as DB).prepare(sql);
    cache.set(sql, statement);
  }
  return statement;
}

export interface ProductRow {
  id: number;
  nama: string;
  harga: number;
  kategori: string;
  gambar: string;
  versi_gambar: string;
  created_at: string;
  updated_at: string;
}

export type Product = ProductRow;

export interface VersionInfo {
  version: string;
  total: number;
  hash: string;
}

export interface ProductCreateInput {
  nama: string;
  harga: number;
  kategori: string;
}

export type ProductUpdateInput = ProductCreateInput;

export class DuplicateProductNameError extends Error {
  constructor() {
    super('Nama produk sudah ada');
    this.name = 'DuplicateProductNameError';
  }
}

export class DuplicateCategoryNameError extends Error {
  constructor() {
    super('Nama kategori sudah ada');
    this.name = 'DuplicateCategoryNameError';
  }
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS products (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama TEXT NOT NULL,
  harga INTEGER NOT NULL CHECK (harga > 0),
  kategori TEXT NOT NULL DEFAULT '',
  gambar TEXT NOT NULL DEFAULT '',
  versi_gambar TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  nama TEXT NOT NULL,
  created_at TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS app_meta (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_products_nama ON products(nama COLLATE NOCASE);
CREATE INDEX IF NOT EXISTS idx_products_kategori ON products(kategori);
CREATE INDEX IF NOT EXISTS idx_products_harga ON products(harga);
CREATE INDEX IF NOT EXISTS idx_products_updated ON products(updated_at);
CREATE UNIQUE INDEX IF NOT EXISTS idx_categories_nama ON categories(nama COLLATE NOCASE);
`;

const PRODUCT_SELECT = `
  SELECT id, nama, harga, kategori, gambar, versi_gambar, created_at, updated_at
  FROM products
`;

export function openDatabase(dbPath: string): DB {
  if (dbPath !== ':memory:') {
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  }
  const db = new Database(dbPath);
  const pragmas = [
    'journal_mode = WAL',
    'synchronous = NORMAL',
    'cache_size = -8000',
    'busy_timeout = 5000',
    'temp_store = MEMORY',
  ];
  for (const pragma of pragmas) {
    db.pragma(pragma);
  }
  db.exec(SCHEMA);
  prepare(db, "INSERT OR IGNORE INTO app_meta (key, value) VALUES ('revision', '1')").run();
  const seedNow = new Date().toISOString();
  const categories = prepare(
    db,
    "SELECT DISTINCT TRIM(kategori) AS nama FROM products WHERE TRIM(kategori) != ''",
  ).all() as { nama: string }[];
  const insertCategory = prepare(
    db,
    'INSERT OR IGNORE INTO categories (nama, created_at) VALUES (?, ?)',
  );
  const seedCategories = db.transaction(() => {
    for (const category of categories) {
      insertCategory.run(category.nama, seedNow);
    }
  });
  seedCategories();
  return db;
}

function mapProduct(row: ProductRow): Product {
  return {
    id: row.id,
    nama: row.nama,
    harga: row.harga,
    kategori: row.kategori,
    gambar: row.gambar,
    versi_gambar: row.versi_gambar,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}

export function listAllProducts(db: DB): Product[] {
  const rows = prepare(
    db,
    `${PRODUCT_SELECT} ORDER BY nama COLLATE NOCASE ASC, id ASC`,
  ).all() as ProductRow[];
  return rows.map(mapProduct);
}

export function getProductById(db: DB, id: number): Product | undefined {
  const row = prepare(db, `${PRODUCT_SELECT} WHERE id = ?`).get(id) as ProductRow | undefined;
  return row ? mapProduct(row) : undefined;
}

function escapeLike(value: string): string {
  return value.replace(/[\\%_]/g, '\\$&');
}

export interface SearchOptions {
  search: string;
  kategori: string;
  page: number;
  limit: number;
}

export function searchProducts(
  db: DB,
  options: SearchOptions,
): { products: Product[]; total: number } {
  const where: string[] = ['1 = 1'];
  const params: (string | number)[] = [];

  if (options.search !== '') {
    where.push("nama LIKE ? ESCAPE '\\'");
    params.push(`%${escapeLike(options.search)}%`);
  }
  if (options.kategori !== '') {
    where.push('kategori = ?');
    params.push(options.kategori);
  }

  const whereSql = where.join(' AND ');
  const countRow = prepare(db, `SELECT COUNT(*) AS total FROM products WHERE ${whereSql}`)
    .get(...params) as { total: number };
  const total = countRow.total;

  let query = `${PRODUCT_SELECT} WHERE ${whereSql} ORDER BY nama COLLATE NOCASE ASC, id ASC`;
  const queryParams = [...params];
  if (options.limit > 0) {
    query += ' LIMIT ? OFFSET ?';
    queryParams.push(options.limit, (options.page - 1) * options.limit);
  }

  const rows = prepare(db, query).all(...queryParams) as ProductRow[];
  return { products: rows.map(mapProduct), total };
}

export function getCategories(db: DB): string[] {
  const rows = prepare(
    db,
    `SELECT MIN(category_name) AS nama FROM (
       SELECT nama AS category_name FROM categories
       UNION ALL
       SELECT DISTINCT kategori AS category_name FROM products WHERE kategori != ''
     )
     GROUP BY category_name COLLATE NOCASE
     ORDER BY nama COLLATE NOCASE ASC`,
  ).all() as { nama: string }[];
  return rows.map((row) => row.nama);
}

export function createCategory(db: DB, nama: string): string {
  const run = db.transaction((): string => {
    const existingCategory = prepare(
      db,
      'SELECT id FROM categories WHERE nama = ? COLLATE NOCASE LIMIT 1',
    ).get(nama);
    if (existingCategory) {
      throw new DuplicateCategoryNameError();
    }
    const existingOnProduct = prepare(
      db,
      'SELECT 1 FROM products WHERE kategori = ? COLLATE NOCASE LIMIT 1',
    ).get(nama);
    if (existingOnProduct) {
      throw new DuplicateCategoryNameError();
    }
    prepare(db, 'INSERT INTO categories (nama, created_at) VALUES (?, ?)').run(
      nama,
      new Date().toISOString(),
    );
    bumpRevision(db);
    return nama;
  });

  return run();
}

export function deleteCategory(
  db: DB,
  nama: string,
): { deleted: boolean; clearedProducts: number } {
  const run = db.transaction((): { deleted: boolean; clearedProducts: number } => {
    const catResult = prepare(db, 'DELETE FROM categories WHERE nama = ? COLLATE NOCASE').run(
      nama,
    );
    const now = new Date().toISOString();
    const prodResult = prepare(
      db,
      "UPDATE products SET kategori = '', updated_at = ? WHERE kategori = ? COLLATE NOCASE",
    ).run(now, nama);
    const deleted = catResult.changes > 0 || prodResult.changes > 0;
    if (deleted) {
      bumpRevision(db);
    }
    return { deleted, clearedProducts: prodResult.changes };
  });

  return run();
}

export function getRevision(db: DB): number {
  const row = prepare(db, "SELECT value FROM app_meta WHERE key = 'revision'").get() as
    | { value: string }
    | undefined;
  const parsed = row ? Number.parseInt(row.value, 10) : 1;
  return Number.isFinite(parsed) ? parsed : 1;
}

function bumpRevision(db: DB): void {
  const result = prepare(
    db,
    "UPDATE app_meta SET value = CAST(CAST(value AS INTEGER) + 1 AS TEXT) WHERE key = 'revision'",
  ).run();
  if (result.changes === 0) {
    prepare(db, "INSERT INTO app_meta (key, value) VALUES ('revision', '2')").run();
  }
}

export function getVersionInfo(db: DB): VersionInfo {
  const row = prepare(
    db,
    "SELECT COALESCE(MAX(updated_at), '') AS latest, COUNT(*) AS total FROM products",
  ).get() as { latest: string; total: number };
  const revision = getRevision(db);
  const latest = row.latest !== '' ? row.latest : '2000-01-01T00:00:00.000Z';
  const hash = createHash('md5')
    .update(`${revision}:${row.total}:${latest}`)
    .digest('hex');
  return { version: latest, total: row.total, hash };
}

function resolveCategoryName(db: DB, rawNama: string, now: string): string {
  const nama = rawNama.trim();
  if (nama === '') return '';
  const existingCategory = prepare(
    db,
    'SELECT nama FROM categories WHERE nama = ? COLLATE NOCASE LIMIT 1',
  ).get(nama) as { nama: string } | undefined;
  if (existingCategory) return existingCategory.nama;
  const existingProduct = prepare(
    db,
    "SELECT kategori AS nama FROM products WHERE kategori = ? COLLATE NOCASE AND kategori != '' LIMIT 1",
  ).get(nama) as { nama: string } | undefined;
  const canonical = existingProduct?.nama ?? nama;
  prepare(db, 'INSERT OR IGNORE INTO categories (nama, created_at) VALUES (?, ?)').run(
    canonical,
    now,
  );
  return canonical;
}

export function createProduct(db: DB, input: ProductCreateInput): Product {
  const run = db.transaction((): Product => {
    const duplicate = prepare(db, 'SELECT id FROM products WHERE nama = ? COLLATE NOCASE LIMIT 1')
      .get(input.nama);
    if (duplicate) {
      throw new DuplicateProductNameError();
    }

    const now = new Date().toISOString();
    const kategori = resolveCategoryName(db, input.kategori, now);
    const result = prepare(
      db,
      `INSERT INTO products (nama, harga, kategori, gambar, versi_gambar, created_at, updated_at)
       VALUES (?, ?, ?, '', '', ?, ?)`,
    ).run(input.nama, input.harga, kategori, now, now);
    bumpRevision(db);

    const created = getProductById(db, Number(result.lastInsertRowid));
    if (!created) {
      throw new Error('Produk gagal dibuat');
    }
    return created;
  });

  return run();
}

export function updateProduct(
  db: DB,
  id: number,
  input: ProductUpdateInput,
): Product | undefined {
  const run = db.transaction((): Product | undefined => {
    const existing = getProductById(db, id);
    if (!existing) return undefined;

    const duplicate = prepare(
      db,
      'SELECT id FROM products WHERE nama = ? COLLATE NOCASE AND id != ? LIMIT 1',
    ).get(input.nama, id);
    if (duplicate) {
      throw new DuplicateProductNameError();
    }

    const now = new Date().toISOString();
    const kategori = resolveCategoryName(db, input.kategori, now);
    prepare(
      db,
      'UPDATE products SET nama = ?, harga = ?, kategori = ?, updated_at = ? WHERE id = ?',
    ).run(input.nama, input.harga, kategori, now, id);
    bumpRevision(db);

    return getProductById(db, id);
  });

  return run();
}

export function deleteProduct(db: DB, id: number): Product | undefined {
  const run = db.transaction((): Product | undefined => {
    const existing = getProductById(db, id);
    if (!existing) return undefined;

    prepare(db, 'DELETE FROM products WHERE id = ?').run(id);
    bumpRevision(db);
    return existing;
  });

  return run();
}

export function countImageReferences(db: DB, gambar: string): number {
  const row = prepare(db, 'SELECT COUNT(*) AS total FROM products WHERE gambar = ?')
    .get(gambar) as { total: number };
  return row.total;
}

export function updateProductImage(
  db: DB,
  id: number,
  gambar: string,
  versiGambar: string,
): { product: Product; oldImage: string } | undefined {
  const run = db.transaction((): { product: Product; oldImage: string } | undefined => {
    const existing = getProductById(db, id);
    if (!existing) return undefined;

    const now = new Date().toISOString();
    prepare(
      db,
      'UPDATE products SET gambar = ?, versi_gambar = ?, updated_at = ? WHERE id = ?',
    ).run(gambar, versiGambar, now, id);
    bumpRevision(db);

    const updated = getProductById(db, id);
    if (!updated) return undefined;
    return { product: updated, oldImage: existing.gambar };
  });

  return run();
}
