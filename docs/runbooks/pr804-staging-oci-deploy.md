# PR #804 · Jalur deploy OCI staging

Dokumen ini menjelaskan kandidat lokal. Pemasangan pada VPS, konfigurasi secret runner, dan aktivasi socket menunggu gerbang commissioning tersendiri.

## Batas akses

- Workflow mengunduh paket privat dan memeriksa receipt di runner. Kunci penerima OCI hanya mengirim paket ke inbox staging. Kunci deploy yang berbeda hanya mengirim SHA commit, ID run, nomor attempt, dan SHA-256 receipt ke akun `diis-stage-ssh`. Kedua langkah memeriksa fingerprint host. Kredensial GHCR tetap di runner.
- `diis-stage-ssh` memakai grup privat. Akun ini hanya dapat menghubungi `/run/diis-staging-oci-deploy.sock`. Akun tersebut tidak memerlukan akses shell interaktif, sudo, grup Docker, socket Docker, konfigurasi deploy, atau state produksi.
- Pekerja lokal `appuser` menjalankan jalur staging yang sudah ada dengan cabang `staging` dan ref `refs/heads/staging` yang ditetapkan server. Pekerja tepercaya memakai layanan staging melalui controller yang ada. Akses Docker milik pekerja host tetap berada di sisi host. Secret atau environment dari akun SSH tidak diteruskan.
- Cakupan ini adalah jalur OCI PR #804. Jalur lama untuk deploy non-OCI tetap tunduk pada kebijakan rilis yang sudah berlaku. Permintaan OCI ditahan jika kunci khusus belum tersedia dan tidak dialihkan ke jalur lama.

## Bahan commissioning

| Bahan | Lokasi dan pemilik |
| --- | --- |
| Gerbang SSH dan dispatcher | `/usr/local/libexec/diis-staging-oci-deploy.py`, root, mode `0644`, direktori hanya dapat ditulis root |
| Unit socket dan service | `/etc/systemd/system/diis-staging-oci-deploy.socket` dan `diis-staging-oci-deploy@.service`, root, mode `0644` |
| Shell pekerja yang terikat review | `/etc/diis/staging-oci-deploy/rollout.sh`, root, mode `0644` |
| Direktori persetujuan | `/etc/diis/staging-oci-deploy/approvals`, root, mode `0755`, seluruh direktori induk dikendalikan root |
| State permintaan | `/home/appuser/.local/state/diis-oci-deploy`, appuser, mode `0700` dan dapat ditelusuri appuser |
| Kredensial peminta | `DIIS_STAGING_OCI_DEPLOY_KEY` di environment GitHub staging, dengan public key dipasang di lokasi `AuthorizedKeysFile` khusus yang dikelola root |

Gunakan batasan public key `restrict,command="/usr/bin/python3 -IB /usr/local/libexec/diis-staging-oci-deploy.py ssh"`. Pertahankan autentikasi public key saja, tanpa forwarding, TTY, atau environment yang dikendalikan akun. Shell login akun harus dapat mengeksekusi perintah tetap OpenSSH. Periksa konfigurasi efektif dan pastikan kunci deploy tidak terpasang untuk pengguna produksi atau `appuser`.

Ekstrak pekerja dari workflow pada commit yang disetujui dengan `prepare-staging-oci-worker.py`. Pemeriksaan ini tidak memasang berkas atau mengaktifkan socket.

```bash
python3 infrastructure/deploy/prepare-staging-oci-worker.py .github/workflows/deploy.yml /tmp/diis-reviewed-rollout.sh
bash -n /tmp/diis-reviewed-rollout.sh
sha256sum /tmp/diis-reviewed-rollout.sh
```

## PWA Push pada staging OCI

Sediakan pasangan VAPID staging yang sudah disetujui melalui `.env.staging` di host. Isi `VAPID_PUBLIC_KEY` dan `NEXT_PUBLIC_VAPID_PUBLIC_KEY` dengan kunci publik yang sama dan pastikan build Web menggunakan kunci itu. `VAPID_PRIVATE_KEY` hanya diperlukan API. `VAPID_SUBJECT` memakai alamat kontak yang dipakai API. Pertahankan pasangan yang sudah digunakan agar langganan aktif tetap berlaku.

Sebelum impor, controller memastikan kunci publik aktif, konfigurasi Compose, dan digest publik di receipt cocok. Controller juga memverifikasi pasangan kunci dan kontak tanpa mencatat nilai konfigurasi. Marker `STAGING_PWA_PUSH_CONFIG_VERIFIED` menunjukkan konfigurasi lulus. Penerimaan pada perangkat dibuktikan dengan satu notifikasi untuk akun dan perangkat staging sintetis setelah commissioning diotorisasi.

## Otorisasi satu run

Setelah review independen dan gerbang GitHub menyetujui kandidat, admin menyiapkan `<run>-<attempt>.json` dari receipt, identitas run, dan hash pekerja yang sudah diperiksa. Gunakan field di bawah dengan nilai aktual dari bukti rilis. Masa berlaku harus masih positif dan maksimum 24 jam. Pasang file secara atomik dengan pemilik root dan mode `0644`.

| Field | Nilai |
| --- | --- |
| `environment` | String `staging` |
| `revision` | Commit SHA yang disetujui, 40 heksadesimal |
| `run` | ID GitHub Actions run, string desimal |
| `attempt` | Nomor attempt GitHub Actions, string desimal |
| `receipt` | SHA-256 receipt terverifikasi, 64 heksadesimal |
| `workerSha256` | SHA-256 shell pekerja yang dipasang, 64 heksadesimal |
| `expiresUnix` | Waktu kedaluwarsa Unix dalam detik, integer |

Periksa fingerprint, izin efektif, dan ruang deploy sebelum persetujuan. Pastikan endpoint produksi, shell, forwarding, dan socket Docker ditolak dari akun peminta. Cocokkan run dan receipt dengan log host sebelum membuka gerbang berikutnya. Jika respons sukses hilang, pengulangan dengan identitas yang sama selama persetujuan berlaku mengembalikan hasil sukses yang sudah tercatat. Jika hasil pekerja belum pasti atau gagal, periksa jurnal controller dan kesehatan staging sebelum menyetujui attempt baru. Pertahankan marker untuk audit.
