# Rilis & Versioning MagniVision

Panduan singkat cara memberi nomor versi dan merilis MagniVision ke client. Workflow rilisnya adalah
GitHub Action [`.github/workflows/release.yml`](../.github/workflows/release.yml); dokumen ini menjelaskan
cara memicunya dan aturan penomorannya. Cara memasang hasil rilis di server client ada di
[`deploy/README.release.md`](../deploy/README.release.md).

## 1. Tiga jenis tag

Repo ini memakai tiga jenis tag. Nomornya **berdiri sendiri-sendiri**, tidak harus sama.

| Tag | Contoh | Menandai | Memicu rilis? |
|---|---|---|---|
| `vX.Y.Z` | `v0.12.0` | Versi produk yang dipasang di client: image `api`, `engine`, `web` dan bundle deploy | **Ya** (`release.yml`) |
| `contract-vX.Y` | `contract-v0.11` | Kontrak backend ↔ frontend: `apps/api/openapi.json`, tipe WebSocket, `docs/fe-contract.md` | Tidak |
| `models-vN` | `models-v1` | File bobot model `.onnx` yang diunduh installer | Tidak |

Satu rilis produk memakai satu kontrak dan satu versi model, misalnya:

```text
v0.12.0  =  magnivision v0.12.0  +  magnivision-fe v0.12.0  +  contract-v0.11  +  models-v1
```

## 2. Aturan nomor versi produk (`vX.Y.Z`)

Format **selalu tiga angka** dengan awalan `v` (Semantic Versioning). `mvctl update <vX.Y.Z>` dan
dokumentasi deploy mengharapkan bentuk ini; jangan pakai `v0.12` atau `0.12.0`.

| Naikkan | Kapan | Contoh |
|---|---|---|
| **PATCH** `v0.12.0` → `v0.12.1` | Hanya perbaikan bug, tanpa fitur baru | Perbaikan crash engine |
| **MINOR** `v0.12.1` → `v0.13.0` | Fitur baru, update dari versi sebelumnya tetap mulus | Aktivasi lisensi ke portal |
| **MAJOR** `v0.x.y` → `v1.0.0` | Perubahan yang memutus kompatibilitas, atau penanda rilis produksi stabil pertama | Client pertama live |

- Saat MINOR naik, PATCH kembali ke 0. Saat MAJOR naik, MINOR dan PATCH kembali ke 0.
- Selama `0.x`, produk dianggap belum stabil penuh. Naikkan ke `v1.0.0` saat client pertama dipakai di produksi.
- **Uji coba** memakai akhiran release candidate: `v0.13.0-rc1`, `v0.13.0-rc2`, … Urutannya selalu lebih
  kecil dari versi resminya (`v0.13.0-rc2` < `v0.13.0`).
- **Satu nomor versi hanya dipakai sekali.** Rilis yang sudah dipasang di client tidak diubah atau dibuat
  ulang; perbaikannya menjadi versi PATCH berikutnya.

## 3. Rilis resmi (push tag)

Rilis resmi selalu memberi tag dengan nomor yang **sama** di dua repo: `magnivision-fe` lebih dulu, lalu
`magnivision`. Alasannya: saat dipicu tag, workflow membangun image `web` dari `magnivision-fe` di ref
yang sama dengan nama tag. Kalau tag FE belum ada, build `web` gagal dan seluruh rilis ikut gagal. Tag di
kedua repo juga memastikan satu nomor versi selalu menunjuk ke kode backend dan frontend yang sama persis.

### Sebelum memberi tag

- [ ] `main` di kedua repo sudah berisi semua yang mau dirilis, dan tesnya lolos.
- [ ] Kalau API atau tipe WebSocket berubah sejak kontrak terakhir: tag `contract-vX.Y` sudah dibuat dan FE
      sudah memakainya (bagian 5).
- [ ] `packages/license/src/prod-keys.json` berisi public key yang dipakai portal untuk menandatangani
      lisensi (sekarang `portal-2026-01`).
- [ ] Nomor versi belum pernah dipakai: `git ls-remote --tags origin v0.13.0` tidak mengeluarkan apa-apa.

### Langkah 1: tag frontend (`magnivision-fe`)

```bash
cd magnivision-fe
git switch main
git pull
git tag -a v0.13.0 -m "MagniVision web v0.13.0

Frontend for MagniVision v0.13.0 (magnivision tag v0.13.0, API contract contract-v0.11)."
git push origin v0.13.0
```

### Langkah 2: tag backend (`magnivision`), ini yang memicu workflow

```bash
cd magnivision
git switch main
git pull
git tag -a v0.13.0 -m "MagniVision v0.13.0

Paired with magnivision-fe v0.13.0, API contract contract-v0.11, models models-v1.

Highlights:
- <perubahan penting 1>
- <perubahan penting 2>"
git push origin v0.13.0
```

`git tag -a` membuat **annotated tag** (menyimpan pembuat, tanggal dan pesan). Selalu pakai `-a`, bukan
`git tag v0.13.0` biasa.

### Langkah 3: pastikan workflow berhasil

Buka **GitHub → MAGNET-BUSDEV/magnivision → Actions → release**, run dari tag `v0.13.0`:

1. Job `build-images` untuk `api`, `engine`, `web` hijau. Image ada di registry sebagai
   `magnivision-<nama>:v0.13.0`. Image `api` dibangun dengan `MV_LICENSE_BUILD=prod`.
2. Job `package-bundle` hijau, dan di tab **Releases** muncul **v0.13.0** dengan file
   `magnivision-deploy-v0.13.0`.

### Langkah 4: update server client

```bash
sudo mvctl update v0.13.0
```

Untuk instalasi baru, ikuti [`deploy/README.release.md`](../deploy/README.release.md).

## 4. Uji coba (run workflow manual)

Untuk menguji sebelum rilis resmi, tanpa membuat tag git:

1. **GitHub → Actions → release → Run workflow**.
2. Isi:
   - `version`: versi release candidate, misalnya `v0.13.0-rc1`. **Jangan pakai nomor rilis resmi**: image
     dengan nomor yang sama di registry akan tertimpa.
   - `fe_ref` (opsional): branch, tag atau commit di `magnivision-fe`, misalnya `main` atau nama branch fitur.
     Kosong berarti sama dengan `version`, yang biasanya tidak ada di repo FE.
   - `registry` (opsional): registry lain, misalnya registry self-hosted milik client.
3. Hasilnya: image dan artifact `magnivision-deploy-<version>` di halaman run tersebut. Run manual **tidak**
   membuat tag git dan **tidak** membuat GitHub Release. Artifact otomatis terhapus setelah masa simpan
   GitHub (default 90 hari).

Server uji bisa memakai hasilnya lewat `download-mv-bundle.sh` (mode artifact, default) atau `install.sh`.

## 5. Tag kontrak (`contract-vX.Y`)

Dibuat saat `apps/api/openapi.json` atau tipe WebSocket berubah dan frontend perlu menyesuaikan. Aturan
lengkapnya ada di [`docs/fe-contract.md`](fe-contract.md) bagian 1.

```bash
cd magnivision
git switch main
git pull
# pastikan docs/fe-contract.md sudah punya entri changelog untuk versi ini
git tag -a contract-v0.12 -m "API contract v0.12"
git push origin contract-v0.12
```

Lalu di repo FE: `npm run contract:pull contract-v0.12`.

Format dua angka. Selama `contract-v0.x`, perubahan yang memutus kompatibilitas masih boleh asalkan dicatat
di changelog; mulai `contract-v1.0` perubahan hanya boleh berupa penambahan.

## 6. Perintah tag yang sering dipakai

```bash
git tag -l 'v*' --sort=-v:refname        # daftar tag rilis, terbaru di atas
git ls-remote --tags origin               # tag yang ada di GitHub
git show v0.12.0                          # isi pesan tag dan commit-nya
git rev-parse v0.12.0^{commit}            # commit yang ditunjuk tag
git log --oneline v0.12.0..main           # perubahan sejak v0.12.0 (bahan pesan tag berikutnya)
git fetch --tags                          # ambil tag terbaru dari GitHub
```

### Salah memberi tag

**Hanya kalau workflow gagal dan belum ada server yang memakai versi itu**, tag boleh dihapus lalu dibuat
ulang di commit yang benar:

```bash
git tag -d v0.13.0                        # hapus di lokal
git push origin --delete v0.13.0          # hapus di GitHub
```

Hapus juga GitHub Release-nya kalau sudah terbentuk. Kalau rilis sudah terpasang di server mana pun,
**jangan** hapus atau pindahkan tag: buat versi PATCH baru (`v0.13.1`).

## 7. Riwayat

| Versi | Tanggal | Catatan |
|---|---|---|
| `v0.1.0-rc5` | sebelum 2026-12-11 | Uji coba run manual. Image ini dibangun saat `prod-keys.json` masih kosong, jadi tidak bisa menerima lisensi apa pun: update ke `v0.12.0`. |
| `v0.12.0` | 2026-12-11 | Rilis bertag pertama (FE `c7ebf39`, BE `649e4d2`). Lisensi v2, key produksi portal `portal-2026-01`, P2C, installer P3A. |
