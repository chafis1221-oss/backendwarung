import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import type { AppConfig } from '../src/config.js';
import { loadConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';

function makeConfig(root: string): AppConfig {
  return {
    port: 0,
    host: '127.0.0.1',
    logLevel: 'silent',
    databasePath: ':memory:',
    imagesDir: path.join(root, 'images'),
    tmpDir: path.join(root, 'tmp'),
    corsOrigin: '*',
    trustProxy: false,
    rateLimitMax: 10000,
    rateLimitWindow: '1 minute',
    maxUploadBytes: 5 * 1024 * 1024,
    imageSize: 64,
    imageQuality: 75,
    maxPixels: 10_000_000,
    maxPageLimit: 1000,
  };
}

test('Validasi query, teks, dan kategori kanonik', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'warung-catalog-validation-'));
  const app = await buildApp({ config: makeConfig(root) });
  await app.ready();
  t.after(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const created = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'Teh Manis', harga: 3000, kategori: 'Minuman' },
  });
  assert.equal(created.statusCode, 201);

  for (const url of [
    '/api/products?page=abc',
    '/api/products?page=0',
    '/api/products?limit=-1',
    '/api/products?limit=abc',
  ]) {
    const response = await app.inject({ method: 'GET', url });
    assert.equal(response.statusCode, 400, url);
  }

  const longSearch = await app.inject({
    method: 'GET',
    url: `/api/products?search=${'a'.repeat(301)}`,
  });
  assert.equal(longSearch.statusCode, 400);

  const longCategory = await app.inject({
    method: 'GET',
    url: `/api/products?kategori=${'a'.repeat(101)}`,
  });
  assert.equal(longCategory.statusCode, 400);

  const badName = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'Teh\nManis', harga: 3000 },
  });
  assert.equal(badName.statusCode, 400);

  const badCategory = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: 'Minuman\tDingin' },
  });
  assert.equal(badCategory.statusCode, 400);

  const caseVariant = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'Kopi Hitam', harga: 4000, kategori: 'minuman' },
  });
  assert.equal(caseVariant.statusCode, 201);
  assert.equal(caseVariant.json().kategori, 'Minuman');

  const categories = await app.inject({ method: 'GET', url: '/api/categories' });
  assert.deepEqual(categories.json(), ['Minuman']);

  const filtered = await app.inject({ method: 'GET', url: '/api/products?kategori=Minuman' });
  assert.equal(filtered.statusCode, 200);
  assert.equal(filtered.json().length, 2);

  const percentCategory = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: 'Promo 50%' },
  });
  assert.equal(percentCategory.statusCode, 201);
  const deletePercent = await app.inject({
    method: 'DELETE',
    url: `/api/categories/${encodeURIComponent('Promo 50%')}`,
  });
  assert.equal(deletePercent.statusCode, 200);
});

test('loadConfig menolak angka env yang tidak valid', () => {
  const config = loadConfig(
    { PORT: '9090', RATE_LIMIT_MAX: '120', IMAGE_QUALITY: '80' },
    '/tmp/warung-config-test',
  );
  assert.equal(config.port, 9090);
  assert.equal(config.rateLimitMax, 120);
  assert.equal(config.imageQuality, 80);

  assert.throws(() => loadConfig({ PORT: 'abc' }), /PORT/);
  assert.throws(() => loadConfig({ PORT: '70000' }), /PORT/);
  assert.throws(() => loadConfig({ PORT: '8089abc' }), /PORT/);
  assert.throws(() => loadConfig({ IMAGE_QUALITY: '101' }), /IMAGE_QUALITY/);
  assert.throws(() => loadConfig({ MAX_PAGE_LIMIT: '0' }), /MAX_PAGE_LIMIT/);
});
