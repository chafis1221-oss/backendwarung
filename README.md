# Warung Catalog Backend

Backend katalog produk baru di `/mnt/storage/warung-catalog` (Node.js 22 + TypeScript + Fastify + SQLite).
Semua endpoint **terbuka tanpa auth**: read, create, update, delete, upload gambar.

> Status: aktif sebagai service systemd `warung-catalog.service`, database sudah dimigrasi (128 produk, 178 gambar).
> `.env` produksi memakai `HOST=0.0.0.0`, jadi API bisa diakses dari LAN di `http://192.168.1.20:8089` (eth0) atau `http://192.168.1.21:8089` (wlan0).
> Backend lama (`/home/warung-app`, port 8088) dan tunnel Cloudflare belum disentuh.
> Client Flutter lama tidak diubah; client Flutter baru akan dibuat terpisah dan memakai kontrak API di bawah.

## Struktur

- `src/server.ts` — entrypoint server
- `src/app.ts` — Fastify app, middleware, semua route
- `src/db.ts` — schema SQLite + query
- `src/migrate.ts` — migrasi data lama + normalisasi gambar
- `src/images.ts` — validasi & resize gambar dengan `sharp`
- `src/config.ts` — konfigurasi dari env
- `src/env.ts` — pembaca `.env` sederhana
- `test/` — test API dan migrasi
- `deploy/warung-catalog.service` — unit systemd
- `scripts/backup.sh` — backup DB + gambar

## Endpoint

| Method | Path | Keterangan |
|---|---|---|
| GET | `/health` | `{"status":"ok"}` |
| GET | `/api/products` | Tanpa filter → array semua produk + ETag. `search` (maks 300), `kategori` (maks 100), `page` (≥1), `limit` (≥0) → filter; `limit>0` mengembalikan `{data,total,page,limit}`; parameter tidak valid → `400` |
| GET | `/api/products/version` | `{version,total,hash}` + ETag; hash berubah setiap ada mutasi (`revision` monotonik) |
| GET | `/api/products/export` | CSV (header: `ID,Nama,Harga,Kategori,Gambar,Versi Gambar,Dibuat,Diupdate`) |
| GET | `/api/categories` | Array kategori unik (urut A-Z, dari tabel `categories` + produk) |
| POST | `/api/categories` | Body JSON `{nama}` → `201 {nama}`; duplikat → `409` |
| DELETE | `/api/categories/:nama` | `200 {status, cleared_products}`; menghapus kategori dan mengosongkan field `kategori` produk terkait |
| GET | `/api/products/:id` | Detail produk |
| POST | `/api/products` | Body JSON `{nama, harga, kategori?}` → `201` produk baru; duplikat nama → `409` |
| PUT | `/api/products/:id` | Body JSON `{nama, harga, kategori?}` → `200 {"status":"ok"}`; **gambar lama dipertahankan** |
| DELETE | `/api/products/:id` | `204`; hapus file gambar jika tidak dipakai produk lain |
| POST | `/api/products/:id/image` | Multipart field `gambar` (JPG/PNG, maks 5 MB) → resize 300×300 JPEG q75; respons `{gambar, versi_gambar, url}` |
| GET | `/images/:filename` | File gambar dari `data/images`, `Cache-Control: immutable` |

Error konsisten: `{"error":true,"code":400,"message":"..."}`. Nama produk/kategori ditolak jika kosong, terlalu panjang, atau mengandung karakter kontrol. Kategori produk dinormalisasi ke ejaan yang sudah ada (case-insensitive). Rate limit 600 request/menit/IP untuk endpoint API/dinamis → `429`; `/health`, `/api/products/version`, dan `/images/:filename` dikecualikan dari hitungan limit (gambar tetap `immutable` 24 jam).

## Konfigurasi

Salin `.env.example` → `.env`. Default penting:

- `HOST=0.0.0.0`, `PORT=8089` (terbuka ke LAN; `.env.example` tetap default aman `127.0.0.1`; tunnel tidak diaktifkan)
- `DATABASE_PATH=/mnt/storage/warung-catalog/data/catalog.db`
- `IMAGES_DIR=/mnt/storage/warung-catalog/data/images`
- `TRUST_PROXY=false` (biarkan `false` selama tidak di belakang reverse proxy/tunnel)
- `CORS_ORIGIN=*`
- `RATE_LIMIT_MAX=600`, `RATE_LIMIT_WINDOW=1 minute` (`/health`, `/api/products/version`, `/images/:filename` bebas rate limit)
- `MAX_UPLOAD_BYTES=5242880`, `IMAGE_SIZE=300`, `IMAGE_QUALITY=75`, `MAX_PIXELS=40000000`
- `MAX_PAGE_LIMIT=1000` (limit lebih besar di-clamp)
- Nilai numerik env divalidasi ketat (bilangan bulat + rentang); nilai tidak valid membuat startup gagal dengan pesan jelas. Rentang: `PORT` 0–65535, `RATE_LIMIT_MAX` 1–1.000.000, `MAX_UPLOAD_BYTES` 1 KB–100 MB, `IMAGE_SIZE` 16–4096, `IMAGE_QUALITY` 1–100, `MAX_PIXELS` 10.000–100.000.000, `MAX_PAGE_LIMIT` 1–10.000.

## Langkah menjalankan ulang (sudah pernah dijalankan)

```bash
cd /mnt/storage/warung-catalog
npm install

# .env sudah ada di lokasi ini (HOST=0.0.0.0); jangan ditimpa jika ingin tetap LAN
# Migrasi membaca /home/warung-app (sumber asli utuh di eMMC root)
npm run migrate -- --dry-run
npm run migrate

npm run typecheck
npm test
npm run build

# jalankan manual untuk smoke test
npm start
# di terminal lain:
curl -s http://127.0.0.1:8089/health
curl -s http://192.168.1.20:8089/api/products/version
```

Yang dilakukan migrasi:

- Membaca 128 produk dari `/home/warung-app/db/warung.db`
- Mengubah 77 `gambar` berisi URL `https://backend.chafis.my.id/images/...` menjadi nama file lokal
- Menghitung ulang `versi_gambar` = MD5 file untuk semua produk bergambar
- Menyalin semua file gambar valid (`jpg/jpeg/png/webp`) ke `data/images`; file asing seperti `.tar.gz` diabaikan
- Mempertahankan ID produk dan mengubah timestamp lama ke ISO 8601 UTC
- Menolak jika ada nama duplikat atau file gambar hilang (kecuali `--allow-missing`)

Opsi migrasi: `--source /path`, `--target-db /path`, `--target-images /path`, `--dry-run`, `--force`, `--allow-missing`.

## Systemd

```bash
useradd --system --no-create-home --shell /usr/sbin/nologin warung 2>/dev/null || true
chown -R warung:warung /mnt/storage/warung-catalog/data
chown root:warung /mnt/storage/warung-catalog/.env && chmod 640 /mnt/storage/warung-catalog/.env

cp /mnt/storage/warung-catalog/deploy/warung-catalog.service /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now warung-catalog
systemctl status warung-catalog --no-pager
```

Service berjalan sebagai user `warung` dengan `ProtectSystem=strict`, hanya `data/` yang bisa ditulis.

## Backup

Backup berjalan otomatis setiap ada perubahan database atau folder gambar, lewat systemd path unit `warung-catalog-backup.path` → `warung-catalog-backup.service`.

- `scripts/backup.sh` memakai `sqlite3 .backup` (aman untuk DB WAL) dan menyalin `data/images` ke dua tujuan sekaligus: `/mnt/storage/warung-catalog-backup/<timestamp>/` dan `/root/warung-catalog-backup/<timestamp>/`.
- Setiap tujuan maksimal menyimpan **7 backup terbaru**. Backup ke-8 masuk, backup paling lama dihapus otomatis.
- `scripts/backup-trigger.sh` memberi jeda 2 detik (debounce), lalu mengulang backup jika data masih berubah saat backup berjalan.
- Backup ditulis ke folder staging dulu, lalu di-rename, jadi folder backup yang terlihat selalu lengkap.
- Unit berjalan sebagai root karena perlu menulis ke `/root`.

Pasang/aktifkan:

```bash
cp /mnt/storage/warung-catalog/deploy/warung-catalog-backup.service /etc/systemd/system/
cp /mnt/storage/warung-catalog/deploy/warung-catalog-backup.path /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now warung-catalog-backup.path
systemctl status warung-catalog-backup.path --no-pager
```

Jalankan backup manual:

```bash
/mnt/storage/warung-catalog/scripts/backup.sh
```

Path yang dipantau: `data/catalog.db`, `data/catalog.db-wal`, dan `data/images`. Backup lama di `/home/warung-app-backup-katalog` dibiarkan apa adanya.

## Catatan keamanan & kompatibilitas

- **Tanpa auth**: siapa pun yang bisa menjangkau port 8089 dapat menulis/menghapus. Saat ini bind `0.0.0.0` untuk akses LAN/APK; **jangan buka port 8089 ke internet** tanpa auth/reverse proxy. Default `.env.example` tetap `127.0.0.1`.
- Client Flutter baru memakai base URL default `http://192.168.1.21:8089` (LAN; alternatif `http://192.168.1.20:8089`) dengan timeout health pendek, cache Hive offline, dan `usesCleartextTraffic` untuk HTTP lokal. Client Flutter lama (`/root/warung-app-backup/frontend`) sengaja tidak diubah dan masih memakai alamat lama `192.168.1.17:8088`.
- PUT hanya mengubah `nama`, `harga`, `kategori`; `gambar`/`versi_gambar` dipertahankan (sesuai `Product.toJson()` klien).
- Versi katalog memakai `revision` yang naik pada setiap create/update/delete/upload, jadi ETag/version tidak colliding.
- Jangan memakai `/mnt/main` atau `/mnt/data`: keduanya di disk `/dev/sda` yang rusak (564 pending sector). Sumber asli di `/home/warung-app` tetap dipertahankan sampai backend baru terbukti berjalan.
