# MagniVision Platform Evolution Addendum: Camera Grouping & RBAC, Inference Scheduling, User Bookmarks, POS Adjustments & MAGNET Admin Portal

- **Status:** Draft (Hasil Meeting 2026-12-08)
- **Tanggal:** 2026-12-08
- **Dasar:** Meeting internal MAGNET (`Kingslaive [ARIA]`, 2026-12-08) — lanjutan dari [2026-11-25-camera-centric-platform-evolution-design.md](./2026-11-25-camera-centric-platform-evolution-design.md)
- **Cakupan Repo:** `zoo-vision` (API, Engine, Contracts, Deploy), `zoo-vision-fe` (Dashboard Site Client), dan repo ke-3 **`magnivision-admin`** (Website Admin Internal MAGNET + Telemetry Daemon `mv-telemetry`)

---

## 1. Pemetaan Hasil Meeting ke Fase Eksekusi

| Fase | Poin Meeting | Ringkasan | Status |
|---|---|---|---|
| **P2A** *(sudah diterapkan)* | License habis → CCTV live tetap jalan, AI inference berhenti; tambah use case cukup update `.lic`; **`MANAGER` bisa add/update license** | MediaMTX tetap live/rekam; `/internal/engine/cameras` → `[]`; `PUT /api/v1/license` & `machineId` dibuka untuk `MANAGER` & `SUPERADMIN` | Selesai di branch `feat/p2a-hybrid-license` |
| **P2C** | **Camera Grouping** (*reading list*) + **Per-User Camera & Group RBAC** | `MANAGER` & `SUPERADMIN` dapat membuat group kamera (many-to-many) dan mengatur kamera/group mana yang boleh diakses tiap `USER` | Siap untuk Implementation Plan |
| **P2C** | **Jadwal Inferensi Model** (jam mulai–selesai) | Konfigurasi jam operasional per `CameraUseCase` (pakai `SiteSettings.timeZone`); di luar jam aktif, engine pause slot (0% beban GPU) sementara CCTV tetap direkam | Siap untuk Implementation Plan |
| **P2C** | **Event Bookmark Pribadi per User** | Tiap user (`USER`+) memiliki daftar bookmark kejadian masing-masing (terpisah dari global `Evidence` / Keep Clip) | Siap untuk Implementation Plan |
| **P2D** *(Open Discussion)* | **Update data inference untuk POS & export harian/interval** | Memerlukan diskusi lanjutan dengan pihak POS (audit-safe adjustment table vs scheduled summary push) | Pending diskusi detail POS |
| **P4** | **Repo ke-3 `magnivision-admin` (Website Admin MAGNET) + Host Telemetry Service (`mv-telemetry`)** | Evolusi `magnivision-license-issuer` menjadi Web Portal internal untuk generate/monitor lisensi + monitoring `htop`/GPU/kamera/model seluruh site client via daemon host opsional | Setelah P3A (packaging & installer) |

---

## 2. Phase P2C — Camera Grouping & Per-User Camera/Group RBAC

### 2.1 Konsep & Aturan Bisnis
- **Camera Grouping (ala *reading list* / playlist):**
  - `MANAGER` dan `SUPERADMIN` dapat membuat, mengubah, dan menghapus `CameraGroup` (misal `"Gerbang Utama"`, `"Area Resto Lt 1"`, `"Shift Malam"`).
  - Relasi **many-to-many**: 1 kamera dapat dimasukkan ke lebih dari 1 group sekaligus.
- **Per-User Access Control (`USER` role scoping):**
  - `SUPERADMIN` dan `MANAGER` selalu memiliki akses ke **semua kamera dan semua group**.
  - Untuk akun `USER`, `MANAGER` dan `SUPERADMIN` dapat men-assign:
    1. **Kamera spesifik** (`UserCameraAccess`), dan/atau
    2. **Group kamera** (`UserCameraGroupAccess`), dan/atau
    3. Flag opsional `User.allCamerasAccess` (default `false` untuk user baru; bila `true`, user dapat melihat semua kamera tanpa perlu centang satu per satu).
  - **Hak akses efektif `USER`:**
    ```text
    allowedCameraIds = User.allCamerasAccess
      ? ALL_CAMERAS
      : union(UserCameraAccess.cameraId, CameraGroupMember.cameraId for groupId in UserCameraGroupAccess)
    ```
  - **API Token (`ApiToken`):** jika `role === 'USER'`, mewarisi `allowedCameraIds` dari `createdBy` atau mendukung scope kamera eksplisit (diputuskan saat plan P2C; default aman: scope mengikuti user pembuat token).

### 2.2 Skema Database (`apps/api/prisma/schema.prisma`)
```prisma
model CameraGroup {
  id          String                  @id @default(uuid()) @db.Uuid
  name        String                  @unique
  description String?
  createdById String?                 @db.Uuid
  createdAt   DateTime                @default(now()) @db.Timestamptz(3)
  updatedAt   DateTime                @updatedAt @db.Timestamptz(3)
  members     CameraGroupMember[]
  userAccess  UserCameraGroupAccess[]
}

model CameraGroupMember {
  groupId   String      @db.Uuid
  group     CameraGroup @relation(fields: [groupId], references: [id], onDelete: Cascade)
  cameraId  String
  camera    Camera      @relation(fields: [cameraId], references: [id], onDelete: Cascade)
  createdAt DateTime    @default(now()) @db.Timestamptz(3)

  @@id([groupId, cameraId])
  @@index([cameraId])
}

model UserCameraAccess {
  userId    String   @db.Uuid
  user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
  cameraId  String
  camera    Camera   @relation(fields: [cameraId], references: [id], onDelete: Cascade)
  createdAt DateTime @default(now()) @db.Timestamptz(3)

  @@id([userId, cameraId])
  @@index([cameraId])
}

model UserCameraGroupAccess {
  userId    String      @db.Uuid
  user      User        @relation(fields: [userId], references: [id], onDelete: Cascade)
  groupId   String      @db.Uuid
  group     CameraGroup @relation(fields: [groupId], references: [id], onDelete: Cascade)
  createdAt DateTime    @default(now()) @db.Timestamptz(3)

  @@id([userId, groupId])
  @@index([groupId])
}
```
*(Tambahkan `allCamerasAccess Boolean @default(false)` pada model `User`; migrasi data existing `USER` dapat mempertahankan `allCamerasAccess = true` agar user lama tidak tiba-tiba kehilangan tampilan saat upgrade).*

### 2.3 Enforcement Terpusat (`CameraAccessService`)
Seluruh endpoint operasional wajib menyaring berdasarkan `allowedCameraIds(actor)`:
- `GET /api/v1/cameras`, `GET /api/v1/cameras/:id` (`404` jika di luar akses), `GET /api/v1/camera-status`, `GET /api/v1/cameras/:id/status`.
- `GET /api/v1/events`, `GET /api/v1/intervals`, `GET /api/v1/reports/*`, `GET /api/v1/exports/*.csv`, `POST /api/v1/exports/jobs`.
- `GET /media/snapshots/*`, `GET /media/clips/*`, `GET /api/v1/auth/check` (Caddy `forward_auth` untuk WHEP WebRTC `/media/webrtc/mv_<cameraId>/whep` — memblokir akses live stream kamera yang tidak diizinkan!).
- WebSocket `/ws`: room `status` & `alerts` memfilter pesan per socket berdasarkan `allowedCameraIds`.

### 2.4 REST Endpoints Baru (P2C Grouping & RBAC)
- `GET /api/v1/camera-groups` (`USER`+ melihat group yang ia miliki aksesnya; `MANAGER`+ melihat semua group).
- `POST /api/v1/camera-groups`, `PATCH /api/v1/camera-groups/:id`, `DELETE /api/v1/camera-groups/:id` (`MANAGER`+).
- `PUT /api/v1/camera-groups/:id/cameras` (`MANAGER`+ — replace daftar kamera di dalam group).
- `PUT /api/v1/camera-groups/:id/users` (`MANAGER`+ — assign user mana saja yang boleh mengakses group).
- `GET /api/v1/users/:id/camera-access` & `PUT /api/v1/users/:id/camera-access` (`MANAGER`+ — set `allCamerasAccess`, `cameraIds[]`, `groupIds[]` untuk `USER`).

---

## 3. Phase P2C — Jadwal Inferensi Model (Active Hours per Use Case)

### 3.1 Desain Konfigurasi
- Disimpan sebagai kolom opsional `schedule Json?` pada `CameraUseCase` (dapat diatur oleh `MANAGER` & `SUPERADMIN` melalui `PATCH /api/v1/cameras/:id/usecases/:useCase`).
- Nilai `null` = **aktif 24/7** (backward compatible penuh).
- Struktur JSON:
  ```json
  {
    "enabled": true,
    "days": [1, 2, 3, 4, 5, 6, 7],
    "windows": [
      { "start": "08:00", "end": "22:00" }
    ]
  }
  ```
  - `days`: ISO weekday `1` (Senin) s/d `7` (Minggu).
  - `windows`: array 1–4 rentang `"HH:MM"` dalam `SiteSettings.timeZone` (mendukung *overnight window* ketika `end < start`, misal `22:00` → `06:00`).

### 3.2 Eksekusi di Engine (`services/engine`)
- `/internal/engine/cameras` menyertakan `timeZone` (dari `SiteSettings`) dan `schedule` pada tiap `EngineCameraUseCase`.
- Di `CameraWorker._loop()`:
  - Setiap `_PipelineSlot` mengecek apakah waktu lokal saat ini berada di dalam `schedule`.
  - Di luar jadwal: slot **melewati inferensi AI** (0% beban GPU) dan melaporkan `state: "scheduled_off"` di `cam:{id}:status`.
  - Bila **seluruh** slot aktif pada 1 kamera sedang `scheduled_off`, `CameraWorker` dapat men-throttle/pause stream decode RTSP (sementara MediaMTX tetap merekam & melayani live WebRTC!).

---

## 4. Phase P2C — Event Bookmark Pribadi per User

- Terpisah dari `Evidence` (*Keep Clip* global level site yang mencegah retention).
- **Skema Database:**
  ```prisma
  model EventBookmark {
    userId    String   @db.Uuid
    user      User     @relation(fields: [userId], references: [id], onDelete: Cascade)
    eventId   String
    event     Event    @relation(fields: [eventId], references: [id], onDelete: Cascade)
    note      String?
    createdAt DateTime @default(now()) @db.Timestamptz(3)

    @@id([userId, eventId])
    @@index([userId, createdAt])
  }
  ```
- **REST Endpoints (`USER`+, tetap patuh pada `CameraAccessService`):**
  - `PUT /api/v1/events/:id/bookmark` (body opsional `{ note?: string }`, idempotent).
  - `DELETE /api/v1/events/:id/bookmark` (`204`).
  - `GET /api/v1/bookmarks` (cursor-paginated list event yang di-bookmark oleh user yang sedang login).
  - `GET /api/v1/events`: tambah filter opsional `?bookmarked=true` dan field `bookmarked: boolean` (serta `bookmarkNote: string | null`) khusus milik actor yang sedang login.

---

## 5. Phase P2D — POS Inference Data Adjustment & Scheduled Export (Draft / Open Discussion)

> **Status:** Menunggu diskusi lanjutan dengan tim bisnis & tim integrasi POS sebelum dikunci ke implementation plan.

Dua kebutuhan yang akan diklarifikasi:
1. **Export harian / interval untuk POS:**
   - Saat ini CSV export bebas rentang tanggal, PDF summary, Public Integration API (`/api/integration-docs`), dan real-time Webhook (P2B) sudah tersedia.
   - Perlu dipastikan apakah POS membutuhkan **scheduled summary push** otomatis (misal tiap 1 jam atau 23:59 harian ke endpoint POS) atau cukup menarik via API/CSV.
2. **Update / koreksi data inference untuk POS:**
   - Tabel `Event` dan `Interval` bersifat **strictly append-only** demi integritas audit/evidence.
   - Jika operator perlu mengoreksi hasil AI (misal koreksi plat nomor atau hitungan transaksi), desain yang direkomendasikan adalah tabel terpisah **`EventAdjustment`** (menyimpan `eventId`, `correctedData Json`, `reason`, `authorId`, `createdAt`) — nilai mentah AI tetap utuh, sedangkan endpoint/export POS menyajikan nilai efektif dengan jejak audit lengkap.

---

## 6. Phase P4 — Repo ke-3 `magnivision-admin` & Host Telemetry Daemon (`mv-telemetry`)

Repo internal ke-3 (`github.com/MAGNET-BUSDEV/magnivision-admin`) berevolusi dari blueprint CLI `magnivision-license-issuer` menjadi **Website Admin Internal MAGNET** yang mencakup 2 modul utama:

### 6.1 Modul 1 — License Generator & Site Registry (Web UI Internal)
- Menggantikan CLI manual & `sites.yaml` dengan dashboard internal:
  - Daftar seluruh client & server (`siteId`, `customer`, `machineId`, versi terpasang, tanggal expired, status `ACTIVE`/`GRACE`/`EXPIRED`).
  - Form generate `.lic` (`standard` & `trial` 30 hari) menggunakan format `mv1` Ed25519 yang sama dengan `@magnivision/license`.
  - Riwayat audit seluruh lisensi yang diterbitkan & notifikasi renewal (`<= 30 hari`).
- **Keamanan wajib:**
  - Halaman Web Admin & API penerbitan lisensi **harus berada di balik VPN / Cloudflare Zero Trust Access + MFA**, terpisah dari endpoint publik penerimaan telemetri.
  - Private key Ed25519 disimpan terenkripsi/KMS dan menggunakan rotasi `kid`.

### 6.2 Modul 2 — Fleet Resource & Health Monitoring (`mv-telemetry`)
- **Arsitektur Telemetry di Server Client:**
  - 1 daemon host ringan (**`mv-telemetry.service`**, systemd di Ubuntu — misal single-binary Go ~5 MB RAM, terpasang opsional via `install.sh` di Phase 3A; dapat dimatikan untuk site air-gapped).
  - Mengumpulkan 2 sumber data tiap 30–60 detik:
    1. **Host `htop` & Container Health (langsung dari OS host):** CPU per-core & load average (`/proc`), RAM & swap, disk usage, GPU utilization / VRAM / temperature (`nvidia-smi`), serta status container Docker (`api`, `engine`, `mediamtx`, `postgres`, `redis`) — sehingga **tetap dapat melapor meskipun container `api` atau `engine` crash/OOM**.
    2. **Application Summary (dari lokal `GET http://127.0.0.1:3001/internal/telemetry/summary`):** jumlah kamera (`total`, `enabled`, `online`, `offline`), ringkasan per use case (`activeCount`, `avgFps`, `errorCount`), status model (`ready`, `failed`), dan status lisensi (`status`, `daysRemaining`, `overQuota`).
  - Mengirim 1 payload JSON (~2 KB) lewat **outbound HTTPS POST** ke `magnivision-admin` dengan `TELEMETRY_TOKEN` unik per site (zero inbound port di firewall client).
- **Aturan Privasi Ketat:**
  - Hanya mengirim metadata kesehatan teknis; **dilarang keras** mengirim frame video, snapshot, URL/password RTSP, plat nomor, isi event bisnis, atau data user client.
- **Alerting di `magnivision-admin`:**
  - Absent heartbeat (> 3–5 menit) → status site `OFFLINE`.
  - Container crash, disk > 90%, GPU overheat, atau kamera/model error → notifikasi ke tim ops MAGNET.

### 6.3 Modul 3 — Online Installer Bootstrap (Server MAGNET)
- `magnivision-admin` (berjalan di server MAGNET berdampingan dengan registry `${MV_REGISTRY}`) juga berperan sebagai **host online installer per-site**:
  - Sumber `docker-compose.release.yml`, `install.sh`, `mvctl`, dan paket `magnivision-deploy-vX.Y.Z.tar.gz` **tetap berversi di repo `zoo-vision` (Phase P3A)**.
  - Admin membuat site baru di `magnivision-admin` → menghasilkan **one-time / short-lived install token** (misal berlaku 24 jam) dan perintah 1 baris:
    ```bash
    curl -fsSL https://admin.magnet.co.id/install/<one-time-token> | sudo bash
    ```
  - Bootstrap script mengunduh `magnivision-deploy-vX.Y.Z.tar.gz`, menyuntikkan parameter per-site (`MV_VERSION`, `MV_REGISTRY`, kredensial pull khusus client, `SITE_ID`, `TELEMETRY_URL`, `TELEMETRY_TOKEN`), menjalankan `install.sh` + `mv-telemetry`, dan otomatis melaporkan `machineId` ke `magnivision-admin` agar admin dapat langsung menerbitkan `.lic`.
