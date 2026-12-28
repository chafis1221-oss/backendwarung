import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import sharp from 'sharp';
import type { AppConfig } from '../src/config.js';
import { buildApp } from '../src/app.js';

function makeConfig(root: string, overrides: Partial<AppConfig> = {}): AppConfig {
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
    ...overrides,
  };
}

function multipartBody(
  boundary: string,
  field: string,
  filename: string,
  contentType: string,
  data: Buffer,
): Buffer {
  return Buffer.concat([
    Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="${field}"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`,
    ),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
}

test('API katalog: CRUD, filter, ETag, upload, export, hapus', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'warung-catalog-test-'));
  const config = makeConfig(root);
  const app = await buildApp({ config });
  await app.ready();
  t.after(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const health = await app.inject({ method: 'GET', url: '/health' });
  assert.equal(health.statusCode, 200);
  assert.deepEqual(health.json(), { status: 'ok' });

  const create1 = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: '  Kopi Susu  ', harga: 5000, kategori: 'Minuman' },
  });
  assert.equal(create1.statusCode, 201);
  const product1 = create1.json();
  assert.equal(product1.nama, 'Kopi Susu');
  assert.equal(product1.harga, 5000);
  assert.equal(product1.kategori, 'Minuman');
  assert.equal(product1.gambar, '');
  assert.ok(product1.created_at.endsWith('Z'));
  assert.ok(!product1.created_at.startsWith('0001'));

  const create2 = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'Indomie', harga: 3500, kategori: 'Makanan' },
  });
  assert.equal(create2.statusCode, 201);
  const product2 = create2.json();

  const duplicate = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'kopi susu', harga: 1000, kategori: 'Lain-lain' },
  });
  assert.equal(duplicate.statusCode, 409);
  assert.equal(duplicate.json().message, 'Nama produk sudah ada');

  const invalidPrice = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'Gratisan', harga: 0 },
  });
  assert.equal(invalidPrice.statusCode, 400);

  const emptyName = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: '   ', harga: 1000 },
  });
  assert.equal(emptyName.statusCode, 400);

  const badJson = await app.inject({
    method: 'POST',
    url: '/api/products',
    headers: { 'content-type': 'application/json' },
    payload: '{"nama":',
  });
  assert.equal(badJson.statusCode, 400);
  assert.equal(badJson.json().message, 'Format JSON tidak valid');

  const list = await app.inject({ method: 'GET', url: '/api/products' });
  assert.equal(list.statusCode, 200);
  assert.equal(list.json().length, 2);
  const etag = list.headers.etag;
  assert.ok(typeof etag === 'string' && etag.startsWith('"'));

  const notModified = await app.inject({
    method: 'GET',
    url: '/api/products',
    headers: { 'if-none-match': etag as string },
  });
  assert.equal(notModified.statusCode, 304);

  const search = await app.inject({ method: 'GET', url: '/api/products?search=kopi' });
  assert.equal(search.statusCode, 200);
  assert.equal(search.json().length, 1);
  assert.equal(search.json()[0].nama, 'Kopi Susu');

  const byCategory = await app.inject({ method: 'GET', url: '/api/products?kategori=Minuman' });
  assert.equal(byCategory.statusCode, 200);
  assert.equal(byCategory.json().length, 1);

  const paged = await app.inject({ method: 'GET', url: '/api/products?limit=1&page=1' });
  assert.equal(paged.statusCode, 200);
  assert.equal(paged.json().total, 2);
  assert.equal(paged.json().data.length, 1);
  assert.equal(paged.json().page, 1);
  assert.equal(paged.json().limit, 1);

  const page2 = await app.inject({ method: 'GET', url: '/api/products?limit=1&page=2' });
  assert.equal(page2.json().data.length, 1);
  assert.notEqual(page2.json().data[0].id, paged.json().data[0].id);

  const categories = await app.inject({ method: 'GET', url: '/api/categories' });
  assert.deepEqual(categories.json(), ['Makanan', 'Minuman']);

  const versionBeforeCat = await app.inject({ method: 'GET', url: '/api/products/version' });
  const createCat = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: '  Alat Tulis  ' },
  });
  assert.equal(createCat.statusCode, 201);
  assert.deepEqual(createCat.json(), { nama: 'Alat Tulis' });

  const dupCat = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: 'alat tulis' },
  });
  assert.equal(dupCat.statusCode, 409);

  const dupCatExisting = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: 'minuman' },
  });
  assert.equal(dupCatExisting.statusCode, 409);

  const badCat = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: '   ' },
  });
  assert.equal(badCat.statusCode, 400);

  const categoriesAfterAdd = await app.inject({ method: 'GET', url: '/api/categories' });
  assert.deepEqual(categoriesAfterAdd.json(), ['Alat Tulis', 'Makanan', 'Minuman']);

  const versionAfterCat = await app.inject({ method: 'GET', url: '/api/products/version' });
  assert.notEqual(versionAfterCat.json().hash, versionBeforeCat.json().hash);

  const delCat = await app.inject({
    method: 'DELETE',
    url: `/api/categories/${encodeURIComponent('Alat Tulis')}`,
  });
  assert.equal(delCat.statusCode, 200);
  assert.deepEqual(delCat.json(), { status: 'ok', cleared_products: 0 });

  const delCatMissing = await app.inject({
    method: 'DELETE',
    url: `/api/categories/${encodeURIComponent('Tidak Ada')}`,
  });
  assert.equal(delCatMissing.statusCode, 404);

  const delUsedCat = await app.inject({
    method: 'POST',
    url: '/api/categories',
    payload: { nama: 'Sementara' },
  });
  assert.equal(delUsedCat.statusCode, 201);
  const prodTemp = await app.inject({
    method: 'POST',
    url: '/api/products',
    payload: { nama: 'Produk Sementara', harga: 1500, kategori: 'Sementara' },
  });
  assert.equal(prodTemp.statusCode, 201);
  const prodCategory = await app.inject({ method: 'GET', url: '/api/categories' });
  assert.ok(prodCategory.json().includes('Sementara'));
  const delTempCat = await app.inject({
    method: 'DELETE',
    url: `/api/categories/${encodeURIComponent('Sementara')}`,
  });
  assert.equal(delTempCat.statusCode, 200);
  assert.deepEqual(delTempCat.json(), { status: 'ok', cleared_products: 1 });
  const prodAfterDelCat = await app.inject({
    method: 'GET',
    url: `/api/products/${prodTemp.json().id}`,
  });
  assert.equal(prodAfterDelCat.json().kategori, '');
  await app.inject({ method: 'DELETE', url: `/api/products/${prodTemp.json().id}` });

  const categoriesRestored = await app.inject({ method: 'GET', url: '/api/categories' });
  assert.deepEqual(categoriesRestored.json(), ['Makanan', 'Minuman']);

  const version1 = await app.inject({ method: 'GET', url: '/api/products/version' });
  assert.equal(version1.statusCode, 200);
  const versionInfo1 = version1.json();
  assert.equal(versionInfo1.total, 2);
  assert.equal(versionInfo1.hash.length, 32);

  const version304 = await app.inject({
    method: 'GET',
    url: '/api/products/version',
    headers: { 'if-none-match': version1.headers.etag as string },
  });
  assert.equal(version304.statusCode, 304);

  const getById = await app.inject({ method: 'GET', url: `/api/products/${product1.id}` });
  assert.equal(getById.statusCode, 200);
  assert.equal(getById.json().nama, 'Kopi Susu');

  const missing = await app.inject({ method: 'GET', url: '/api/products/999999' });
  assert.equal(missing.statusCode, 404);

  const badId = await app.inject({ method: 'GET', url: '/api/products/abc' });
  assert.equal(badId.statusCode, 400);

  const update = await app.inject({
    method: 'PUT',
    url: `/api/products/${product2.id}`,
    payload: { nama: 'Indomie Goreng', harga: 4000, kategori: 'Makanan' },
  });
  assert.equal(update.statusCode, 200);
  assert.deepEqual(update.json(), { status: 'ok' });

  const afterUpdate = await app.inject({ method: 'GET', url: `/api/products/${product2.id}` });
  assert.equal(afterUpdate.json().nama, 'Indomie Goreng');
  assert.equal(afterUpdate.json().harga, 4000);

  const conflictUpdate = await app.inject({
    method: 'PUT',
    url: `/api/products/${product2.id}`,
    payload: { nama: 'Kopi Susu', harga: 4000, kategori: 'Makanan' },
  });
  assert.equal(conflictUpdate.statusCode, 409);

  const missingUpdate = await app.inject({
    method: 'PUT',
    url: '/api/products/999999',
    payload: { nama: 'Apapun', harga: 4000 },
  });
  assert.equal(missingUpdate.statusCode, 404);

  const png = await sharp({
    create: { width: 10, height: 10, channels: 4, background: { r: 255, g: 0, b: 0, alpha: 0.5 } },
  })
    .png()
    .toBuffer();
  const boundary = '----warungtestboundary';
  const upload = await app.inject({
    method: 'POST',
    url: `/api/products/${product1.id}/image`,
    headers: { 'content-type': `multipart/form-data; boundary=${boundary}` },
    payload: multipartBody(boundary, 'gambar', 'foto.png', 'image/png', png),
  });
  assert.equal(upload.statusCode, 200);
  const uploaded = upload.json();
  assert.match(uploaded.gambar, new RegExp(`^${product1.id}-[0-9a-f]{32}\\.jpg$`));
  assert.equal(uploaded.versi_gambar.length, 32);
  assert.equal(uploaded.url, `/images/${uploaded.gambar}`);

  const meta = await sharp(path.join(config.imagesDir, uploaded.gambar)).metadata();
  assert.equal(meta.format, 'jpeg');
  assert.equal(meta.width, 64);
  assert.equal(meta.height, 64);

  const imageResponse = await app.inject({ method: 'GET', url: `/images/${uploaded.gambar}` });
  assert.equal(imageResponse.statusCode, 200);
  assert.equal(imageResponse.headers['content-type'], 'image/jpeg');
  assert.match(String(imageResponse.headers['cache-control']), /immutable/);
  assert.ok(imageResponse.rawPayload.length > 100);

  const traversal = await app.inject({ method: 'GET', url: '/images/..%2Fsecret.jpg' });
  assert.equal(traversal.statusCode, 404);

  const badUploadBoundary = '----badboundary';
  const badUpload = await app.inject({
    method: 'POST',
    url: `/api/products/${product1.id}/image`,
    headers: { 'content-type': `multipart/form-data; boundary=${badUploadBoundary}` },
    payload: multipartBody(
      badUploadBoundary,
      'gambar',
      'fake.jpg',
      'image/jpeg',
      Buffer.from('bukan gambar'),
    ),
  });
  assert.equal(badUpload.statusCode, 400);
  assert.equal(badUpload.json().message, 'Hanya file JPG/PNG yang diizinkan');

  const wrongFieldBoundary = '----wrongfield';
  const wrongField = await app.inject({
    method: 'POST',
    url: `/api/products/${product1.id}/image`,
    headers: { 'content-type': `multipart/form-data; boundary=${wrongFieldBoundary}` },
    payload: multipartBody(wrongFieldBoundary, 'file', 'foto.png', 'image/png', png),
  });
  assert.equal(wrongField.statusCode, 400);
  assert.equal(wrongField.json().message, 'File gambar tidak ditemukan');

  const missingProductUploadBoundary = '----missingproduct';
  const missingProductUpload = await app.inject({
    method: 'POST',
    url: '/api/products/999999/image',
    headers: { 'content-type': `multipart/form-data; boundary=${missingProductUploadBoundary}` },
    payload: multipartBody(missingProductUploadBoundary, 'gambar', 'foto.png', 'image/png', png),
  });
  assert.equal(missingProductUpload.statusCode, 404);

  const updatePreserveImage = await app.inject({
    method: 'PUT',
    url: `/api/products/${product1.id}`,
    payload: { nama: 'Kopi Susu Gula Aren', harga: 6000, kategori: 'Minuman' },
  });
  assert.equal(updatePreserveImage.statusCode, 200);
  const afterPreserve = await app.inject({ method: 'GET', url: `/api/products/${product1.id}` });
  assert.equal(afterPreserve.json().gambar, uploaded.gambar);
  assert.equal(afterPreserve.json().versi_gambar, uploaded.versi_gambar);

  const version2 = await app.inject({ method: 'GET', url: '/api/products/version' });
  assert.notEqual(version2.json().hash, versionInfo1.hash);

  const csv = await app.inject({ method: 'GET', url: '/api/products/export' });
  assert.equal(csv.statusCode, 200);
  assert.match(String(csv.headers['content-type']), /text\/csv/);
  assert.match(String(csv.headers['content-disposition']), /attachment; filename="produk_\d{8}_\d{6}\.csv"/);
  const csvText = csv.body;
  assert.ok(csvText.startsWith('ID,Nama,Harga,Kategori,Gambar,Versi Gambar,Dibuat,Diupdate\n'));
  assert.ok(csvText.includes('Kopi Susu Gula Aren'));

  const del = await app.inject({ method: 'DELETE', url: `/api/products/${product1.id}` });
  assert.equal(del.statusCode, 204);
  await assert.rejects(fs.stat(path.join(config.imagesDir, uploaded.gambar)));

  const afterDelete = await app.inject({ method: 'GET', url: `/api/products/${product1.id}` });
  assert.equal(afterDelete.statusCode, 404);
  const deletedImage = await app.inject({ method: 'GET', url: `/images/${uploaded.gambar}` });
  assert.equal(deletedImage.statusCode, 404);

  const deleteMissing = await app.inject({ method: 'DELETE', url: '/api/products/999999' });
  assert.equal(deleteMissing.statusCode, 404);
});

test('Rate limit endpoint dinamis 429; health/version/gambar dikecualikan', async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'warung-catalog-ratelimit-'));
  const config = makeConfig(root, { rateLimitMax: 2, rateLimitWindow: '1 minute' });
  const app = await buildApp({ config });
  await app.ready();
  t.after(async () => {
    await app.close();
    await fs.rm(root, { recursive: true, force: true });
  });

  const first = await app.inject({ method: 'GET', url: '/api/products' });
  const second = await app.inject({ method: 'GET', url: '/api/products' });
  const third = await app.inject({ method: 'GET', url: '/api/products' });
  assert.equal(first.statusCode, 200);
  assert.equal(second.statusCode, 200);
  assert.equal(third.statusCode, 429);
  assert.equal(third.json().error, true);
  assert.equal(third.json().code, 429);
  assert.equal(third.json().message, 'Terlalu banyak request, coba lagi nanti');

  for (let i = 0; i < 5; i += 1) {
    const health = await app.inject({ method: 'GET', url: '/health' });
    assert.equal(health.statusCode, 200);
    const version = await app.inject({ method: 'GET', url: '/api/products/version' });
    assert.equal(version.statusCode, 200);
  }
  for (let i = 0; i < 5; i += 1) {
    const image = await app.inject({ method: 'GET', url: '/images/tidak-ada.jpg' });
    assert.equal(image.statusCode, 404);
  }

  const stillLimited = await app.inject({ method: 'GET', url: '/api/products' });
  assert.equal(stillLimited.statusCode, 429);
});
