import fs from 'node:fs/promises';
import path from 'node:path';
import { createHash } from 'node:crypto';
import sharp from 'sharp';
import { isSafeImageFilename } from './utils.js';

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

export class ImageValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ImageValidationError';
  }
}

export function isSupportedImageBuffer(buffer: Buffer): boolean {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) {
    return true;
  }
  if (buffer.length >= PNG_SIGNATURE.length && buffer.subarray(0, PNG_SIGNATURE.length).equals(PNG_SIGNATURE)) {
    return true;
  }
  return false;
}

export interface ProcessedImage {
  buffer: Buffer;
  hash: string;
}

export async function processUploadedImage(
  input: Buffer,
  options: { size: number; quality: number; maxPixels: number },
): Promise<ProcessedImage> {
  if (!isSupportedImageBuffer(input)) {
    throw new ImageValidationError('Hanya file JPG/PNG yang diizinkan');
  }

  try {
    const output = await sharp(input, {
      limitInputPixels: options.maxPixels,
      animated: false,
    })
      .rotate()
      .flatten({ background: '#ffffff' })
      .resize(options.size, options.size, { fit: 'cover', position: 'center' })
      .jpeg({ quality: options.quality })
      .toBuffer();

    const hash = createHash('md5').update(output).digest('hex');
    return { buffer: output, hash };
  } catch {
    throw new ImageValidationError('Gambar tidak valid');
  }
}

export async function writeImageAtomic(
  imagesDir: string,
  filename: string,
  buffer: Buffer,
): Promise<void> {
  await fs.mkdir(imagesDir, { recursive: true });
  const targetPath = path.join(imagesDir, filename);
  const tmpPath = path.join(imagesDir, `.upload-${process.pid}-${Date.now()}-${Math.random().toString(16).slice(2)}.tmp`);
  await fs.writeFile(tmpPath, buffer);
  try {
    await fs.rename(tmpPath, targetPath);
  } catch (error) {
    await fs.unlink(tmpPath).catch(() => undefined);
    throw error;
  }
}

export async function removeImageIfSafe(imagesDir: string, filename: string): Promise<void> {
  if (!filename || !isSafeImageFilename(filename)) return;
  const target = path.join(imagesDir, path.basename(filename));
  try {
    await fs.unlink(target);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw error;
  }
}
