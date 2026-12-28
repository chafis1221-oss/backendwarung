import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cors from '@fastify/cors';
import compress from '@fastify/compress';
import multipart from '@fastify/multipart';
import rateLimit from '@fastify/rate-limit';
import fs from 'node:fs/promises';
import path from 'node:path';
import { z, ZodError } from 'zod';
import type { AppConfig } from './config.js';
import {
  openDatabase,
  type DB,
  DuplicateProductNameError,
  DuplicateCategoryNameError,
  listAllProducts,
  getProductById,
  searchProducts,
  getCategories,
  createCategory,
  deleteCategory,
  getVersionInfo,
  createProduct,
  updateProduct,
  deleteProduct,
  countImageReferences,
  updateProductImage,
} from './db.js';
import {
  processUploadedImage,
  ImageValidationError,
  writeImageAtomic,
  removeImageIfSafe,
} from './images.js';
import {
  errorBody,
  md5Hex,
  ifNoneMatchMatches,
  escapeCsvField,
  formatDisplayTimestamp,
  formatFileTimestamp,
  hasControlChars,
  isSafeImageFilename,
} from './utils.js';

const productBodySchema = z.object({
  nama: z
    .string({
      required_error: 'Nama produk wajib diisi',
      invalid_type_error: 'Nama produk wajib diisi',
    })
    .trim()
    .min(1, 'Nama produk wajib diisi')
    .max(300, 'Nama produk terlalu panjang')
    .refine((value) => !hasControlChars(value), 'Nama produk mengandung karakter tidak valid'),
  harga: z
    .number({
      required_error: 'Harga harus lebih dari 0',
      invalid_type_error: 'Harga harus berupa angka',
    })
    .int('Harga harus berupa angka bulat')
    .positive('Harga harus lebih dari 0')
    .max(1_000_000_000_000, 'Harga tidak valid'),
  kategori: z
    .string({ invalid_type_error: 'Kategori tidak valid' })
    .trim()
    .max(100, 'Kategori terlalu panjang')
    .refine((value) => !hasControlChars(value), 'Kategori mengandung karakter tidak valid')
    .optional(),
});

const categoryBodySchema = z.object({
  nama: z
    .string({
      required_error: 'Nama kategori wajib diisi',
      invalid_type_error: 'Nama kategori wajib diisi',
    })
    .trim()
    .min(1, 'Nama kategori wajib diisi')
    .max(100, 'Kategori terlalu panjang')
    .refine((value) => !hasControlChars(value), 'Kategori mengandung karakter tidak valid'),
});

const MIME_TYPES: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.webp': 'image/webp',
};

export interface BuildAppOptions {
  config: AppConfig;
  db?: DB;
}

function firstString(value: unknown): string | undefined {
  if (typeof value === 'string') return value;
  if (Array.isArray(value) && typeof value[0] === 'string') return value[0];
  return undefined;
}

function parseQueryInt(value: unknown, fallback: number, min: number): number | null {
  const raw = firstString(value);
  if (raw === undefined || raw.trim() === '') return fallback;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const parsed = Number.parseInt(trimmed, 10);
  if (!Number.isSafeInteger(parsed) || parsed < min) return null;
  return parsed;
}

function parseIdParam(raw: unknown): number | null {
  if (typeof raw !== 'string' || !/^\d+$/.test(raw)) return null;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isSafeInteger(parsed) || parsed <= 0) return null;
  return parsed;
}

function sendJsonWithEtag(
  request: FastifyRequest,
  reply: FastifyReply,
  payload: string,
  etagSeed: string,
): FastifyReply {
  const etag = `"${etagSeed}"`;
  reply.header('ETag', etag).header('Cache-Control', 'no-cache');
  if (ifNoneMatchMatches(request.headers['if-none-match'], etag)) {
    return reply.code(304).send();
  }
  reply.type('application/json; charset=utf-8');
  return reply.code(200).send(payload);
}

function buildCsv(products: ReturnType<typeof listAllProducts>): string {
  const rows: string[] = [];
  rows.push(
    ['ID', 'Nama', 'Harga', 'Kategori', 'Gambar', 'Versi Gambar', 'Dibuat', 'Diupdate']
      .map(escapeCsvField)
      .join(','),
  );
  for (const product of products) {
    rows.push(
      [
        String(product.id),
        product.nama,
        String(product.harga),
        product.kategori,
        product.gambar,
        product.versi_gambar,
        formatDisplayTimestamp(product.created_at),
        formatDisplayTimestamp(product.updated_at),
      ]
        .map(escapeCsvField)
        .join(','),
    );
  }
  return `${rows.join('\n')}\n`;
}

async function registerRoutes(app: FastifyInstance, db: DB, config: AppConfig): Promise<void> {
  app.get('/health', async () => {
    db.prepare('SELECT 1').get();
    return { status: 'ok' };
  });

  app.get('/api/products', async (request, reply) => {
    const query = (request.query ?? {}) as Record<string, unknown>;
    const search = (firstString(query.search) ?? '').trim();
    const kategori = (firstString(query.kategori) ?? '').trim();
    if (search.length > 300) {
      return reply.code(400).send(errorBody(400, 'Pencarian terlalu panjang'));
    }
    if (kategori.length > 100) {
      return reply.code(400).send(errorBody(400, 'Kategori terlalu panjang'));
    }
    const page = parseQueryInt(query.page, 1, 1);
    if (page === null) {
      return reply.code(400).send(errorBody(400, 'Parameter page tidak valid'));
    }
    let limit = parseQueryInt(query.limit, 0, 0);
    if (limit === null) {
      return reply.code(400).send(errorBody(400, 'Parameter limit tidak valid'));
    }
    if (limit > config.maxPageLimit) limit = config.maxPageLimit;

    if (search === '' && kategori === '' && limit === 0) {
      const products = listAllProducts(db);
      const payload = JSON.stringify(products);
      return sendJsonWithEtag(request, reply, payload, md5Hex(payload));
    }

    const { products, total } = searchProducts(db, { search, kategori, page, limit });
    if (limit > 0) {
      return reply.code(200).send({ data: products, total, page, limit });
    }
    return reply.code(200).send(products);
  });

  app.get('/api/products/version', async (request, reply) => {
    const info = getVersionInfo(db);
    const payload = JSON.stringify(info);
    return sendJsonWithEtag(request, reply, payload, info.hash);
  });

  app.get('/api/products/export', async (request, reply) => {
    const products = listAllProducts(db);
    const filename = `produk_${formatFileTimestamp()}.csv`;
    reply
      .header('Content-Type', 'text/csv; charset=utf-8')
      .header('Content-Disposition', `attachment; filename="${filename}"`)
      .code(200);
    return reply.send(buildCsv(products));
  });

  app.get('/api/categories', async (_request, reply) => {
    return reply.code(200).send(getCategories(db));
  });

  app.post('/api/categories', async (request, reply) => {
    let parsed: z.infer<typeof categoryBodySchema>;
    try {
      parsed = categoryBodySchema.parse(request.body);
    } catch (error) {
      if (error instanceof ZodError) {
        return reply.code(400).send(errorBody(400, error.issues[0]?.message ?? 'Data tidak valid'));
      }
      throw error;
    }

    try {
      const nama = createCategory(db, parsed.nama);
      return reply.code(201).send({ nama });
    } catch (error) {
      if (error instanceof DuplicateCategoryNameError) {
        return reply.code(409).send(errorBody(409, error.message));
      }
      throw error;
    }
  });

  app.delete<{ Params: { nama: string } }>('/api/categories/:nama', async (request, reply) => {
    const nama = request.params.nama.trim();
    if (nama.length === 0 || nama.length > 100 || hasControlChars(nama)) {
      return reply.code(400).send(errorBody(400, 'Nama kategori tidak valid'));
    }
    const result = deleteCategory(db, nama);
    if (!result.deleted) {
      return reply.code(404).send(errorBody(404, 'Kategori tidak ditemukan'));
    }
    return reply.code(200).send({
      status: 'ok',
      cleared_products: result.clearedProducts,
    });
  });

  app.post('/api/products', async (request, reply) => {
    let parsed: z.infer<typeof productBodySchema>;
    try {
      parsed = productBodySchema.parse(request.body);
    } catch (error) {
      if (error instanceof ZodError) {
        return reply.code(400).send(errorBody(400, error.issues[0]?.message ?? 'Data tidak valid'));
      }
      throw error;
    }

    try {
      const product = createProduct(db, {
        nama: parsed.nama,
        harga: parsed.harga,
        kategori: parsed.kategori ?? '',
      });
      return reply.code(201).send(product);
    } catch (error) {
      if (error instanceof DuplicateProductNameError) {
        return reply.code(409).send(errorBody(409, error.message));
      }
      throw error;
    }
  });

  app.get<{ Params: { id: string } }>('/api/products/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) {
      return reply.code(400).send(errorBody(400, 'ID tidak valid'));
    }
    const product = getProductById(db, id);
    if (!product) {
      return reply.code(404).send(errorBody(404, 'Produk tidak ditemukan'));
    }
    return reply.code(200).send(product);
  });

  app.put<{ Params: { id: string } }>('/api/products/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) {
      return reply.code(400).send(errorBody(400, 'ID tidak valid'));
    }

    let parsed: z.infer<typeof productBodySchema>;
    try {
      parsed = productBodySchema.parse(request.body);
    } catch (error) {
      if (error instanceof ZodError) {
        return reply.code(400).send(errorBody(400, error.issues[0]?.message ?? 'Data tidak valid'));
      }
      throw error;
    }

    const existing = getProductById(db, id);
    if (!existing) {
      return reply.code(404).send(errorBody(404, 'Produk tidak ditemukan'));
    }

    try {
      const updated = updateProduct(db, id, {
        nama: parsed.nama,
        harga: parsed.harga,
        kategori: parsed.kategori ?? existing.kategori,
      });
      if (!updated) {
        return reply.code(404).send(errorBody(404, 'Produk tidak ditemukan'));
      }
      return reply.code(200).send({ status: 'ok' });
    } catch (error) {
      if (error instanceof DuplicateProductNameError) {
        return reply.code(409).send(errorBody(409, error.message));
      }
      throw error;
    }
  });

  app.delete<{ Params: { id: string } }>('/api/products/:id', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) {
      return reply.code(400).send(errorBody(400, 'ID tidak valid'));
    }
    const deleted = deleteProduct(db, id);
    if (!deleted) {
      return reply.code(404).send(errorBody(404, 'Produk tidak ditemukan'));
    }
    if (deleted.gambar) {
      const references = countImageReferences(db, deleted.gambar);
      if (references === 0) {
        await removeImageIfSafe(config.imagesDir, deleted.gambar);
      }
    }
    return reply.code(204).send();
  });

  app.post<{ Params: { id: string } }>('/api/products/:id/image', async (request, reply) => {
    const id = parseIdParam(request.params.id);
    if (id === null) {
      return reply.code(400).send(errorBody(400, 'ID tidak valid'));
    }
    const existing = getProductById(db, id);
    if (!existing) {
      return reply.code(404).send(errorBody(404, 'Produk tidak ditemukan'));
    }
    if (!request.isMultipart()) {
      return reply.code(400).send(errorBody(400, 'File gambar tidak ditemukan'));
    }

    let imageBuffer: Buffer;
    try {
      const part = await request.file();
      if (!part || part.fieldname !== 'gambar') {
        part?.file.resume();
        return reply.code(400).send(errorBody(400, 'File gambar tidak ditemukan'));
      }
      imageBuffer = await part.toBuffer();
    } catch (error) {
      const err = error as { code?: string; statusCode?: number };
      if (err.code === 'FST_REQ_FILE_TOO_LARGE' || err.code === 'FST_FILES_LIMIT' || err.statusCode === 413) {
        return reply.code(413).send(errorBody(413, 'Ukuran gambar terlalu besar (maks 5 MB)'));
      }
      request.log.warn({ err: error }, 'multipart upload gagal');
      return reply.code(400).send(errorBody(400, 'File gambar tidak ditemukan'));
    }

    if (imageBuffer.length === 0) {
      return reply.code(400).send(errorBody(400, 'File gambar tidak ditemukan'));
    }

    let processed: { buffer: Buffer; hash: string };
    try {
      processed = await processUploadedImage(imageBuffer, {
        size: config.imageSize,
        quality: config.imageQuality,
        maxPixels: config.maxPixels,
      });
    } catch (error) {
      if (error instanceof ImageValidationError) {
        return reply.code(400).send(errorBody(400, error.message));
      }
      throw error;
    }

    const filename = `${id}-${processed.hash}.jpg`;
    await writeImageAtomic(config.imagesDir, filename, processed.buffer);

    let result: { product: ReturnType<typeof getProductById>; oldImage: string } | undefined;
    try {
      result = updateProductImage(db, id, filename, processed.hash);
    } catch (error) {
      await removeImageIfSafe(config.imagesDir, filename);
      throw error;
    }

    if (!result) {
      await removeImageIfSafe(config.imagesDir, filename);
      return reply.code(404).send(errorBody(404, 'Produk tidak ditemukan'));
    }

    if (result.oldImage && result.oldImage !== filename) {
      const references = countImageReferences(db, result.oldImage);
      if (references === 0) {
        await removeImageIfSafe(config.imagesDir, result.oldImage);
      }
    }

    return reply.code(200).send({
      gambar: filename,
      versi_gambar: processed.hash,
      url: `/images/${filename}`,
    });
  });

  app.get<{ Params: { filename: string } }>('/images/:filename', async (request, reply) => {
    const filename = request.params.filename;
    if (!isSafeImageFilename(filename)) {
      return reply.code(404).send(errorBody(404, 'Not found'));
    }
    const imagesRoot = path.resolve(config.imagesDir);
    const target = path.resolve(imagesRoot, filename);
    if (!target.startsWith(`${imagesRoot}${path.sep}`)) {
      return reply.code(404).send(errorBody(404, 'Not found'));
    }

    let buffer: Buffer;
    try {
      buffer = await fs.readFile(target);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'ENOENT' || code === 'EISDIR') {
        return reply.code(404).send(errorBody(404, 'Not found'));
      }
      throw error;
    }

    const mime = MIME_TYPES[path.extname(filename).toLowerCase()] ?? 'application/octet-stream';
    reply
      .header('Content-Type', mime)
      .header('Cache-Control', 'public, max-age=86400, immutable')
      .header('Content-Length', String(buffer.length))
      .code(200);
    return reply.send(buffer);
  });
}

export async function buildApp(options: BuildAppOptions): Promise<FastifyInstance> {
  const { config } = options;
  const db = options.db ?? openDatabase(config.databasePath);
  const ownsDb = options.db === undefined;

  await fs.mkdir(config.imagesDir, { recursive: true });
  await fs.mkdir(config.tmpDir, { recursive: true });

  const app = Fastify({
    logger: { level: config.logLevel },
    trustProxy: config.trustProxy,
    bodyLimit: 1024 * 1024,
  });

  await app.register(cors, {
    origin:
      config.corsOrigin === '*'
        ? '*'
        : config.corsOrigin
            .split(',')
            .map((origin) => origin.trim())
            .filter(Boolean),
    methods: ['GET', 'HEAD', 'POST', 'PUT', 'DELETE', 'OPTIONS'],
    allowedHeaders: ['Content-Type', 'If-None-Match', 'Accept-Encoding'],
    exposedHeaders: ['ETag', 'Content-Disposition', 'Content-Encoding'],
    maxAge: 86400,
  });

  await app.register(compress, {
    global: true,
    threshold: 1024,
  });

  await app.register(multipart, {
    limits: {
      fileSize: config.maxUploadBytes,
      files: 1,
      fields: 5,
    },
  });

  const rateLimitExemptRoutes = new Set([
    '/health',
    '/api/products/version',
    '/images/:filename',
  ]);

  await app.register(rateLimit, {
    max: config.rateLimitMax,
    timeWindow: config.rateLimitWindow,
    keyGenerator: (request) => request.ip,
    allowList: (request) => rateLimitExemptRoutes.has(request.routeOptions.url ?? ''),
    errorResponseBuilder: (_request, context) => {
      const error = new Error('Terlalu banyak request, coba lagi nanti') as Error & {
        statusCode?: number;
      };
      error.statusCode = context.statusCode;
      return error;
    },
  });

  await registerRoutes(app, db, config);

  app.setNotFoundHandler((_request, reply) => {
    return reply.code(404).send(errorBody(404, 'Not found'));
  });

  app.setErrorHandler((error, request, reply) => {
    if (error instanceof ZodError) {
      return reply.code(400).send(errorBody(400, error.issues[0]?.message ?? 'Data tidak valid'));
    }
    const err = error as { statusCode?: number; code?: string };
    if (err.statusCode === 429) {
      return reply.code(429).send(errorBody(429, 'Terlalu banyak request, coba lagi nanti'));
    }
    if (err.code === 'FST_REQ_FILE_TOO_LARGE' || err.statusCode === 413) {
      return reply.code(413).send(errorBody(413, 'Ukuran permintaan terlalu besar'));
    }
    if (
      err.statusCode === 400 ||
      err.code === 'FST_ERR_CTP_INVALID_JSON_BODY' ||
      err.code === 'FST_ERR_CTP_EMPTY_JSON_BODY'
    ) {
      return reply.code(400).send(errorBody(400, 'Format JSON tidak valid'));
    }
    if (err.statusCode === 415) {
      return reply.code(415).send(errorBody(415, 'Content-Type tidak didukung'));
    }
    request.log.error({ err: error }, 'unhandled error');
    return reply.code(500).send(errorBody(500, 'Terjadi kesalahan server'));
  });

  app.addHook('onClose', async () => {
    if (ownsDb) {
      db.close();
    }
  });

  return app;
}
