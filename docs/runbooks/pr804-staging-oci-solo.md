# Persiapan OCI staging dengan satu akun

Jalur ini menyiapkan satu pasangan API dan Web untuk satu slot sekaligus. Workflow berjalan di repo build privat yang sudah tersedia dan menyimpan arsip selama satu hari. Akun yang memicu build dapat memverifikasi hasilnya dari sesi gh yang sama. Paket GHCR tetap dikelola melalui akses privat yang ada.

## Sebelum build

Template `infrastructure/deploy/staging-oci-solo-build.yml` dipasang sebagai `.github/workflows/staging-oci-solo-build.yml` hanya pada repo build privat `smk-darussalam-subah/oci-lab-src-1221031901`, ID `1505083679`. Persetujuan pemasangan, pembukaan arsip repo, dan menjalankan CI merupakan gerbang terpisah. Pastikan pagu organisasi $0 dengan penghentian penggunaan tetap berlaku.

- `DIIS_STAGING_OCI_OPERATOR` berisi login akun GitHub Anda yang sudah ada. GitHub mengikat pemicu awal dan pelaku rerun ke login tersebut.
- `DIIS_STAGING_OCI_GHCR_ENABLED` adalah flag izin mulai di repo privat. Biarkan nonaktif selama HOLD. Flag pada repo utama dan exporter mengikuti izin masing-masing.
- Pakai profil kapasitas API dan Web yang sudah diukur. Workflow menahan pekerjaan jika `DIIS_CI_OCI_API_PEAK_BYTES`, `DIIS_CI_OCI_WEB_PEAK_BYTES`, `DIIS_CI_RESERVE_BYTES` atau `DIIS_CI_OCI_CONTENT_STORE` untuk job terkait belum tersedia atau filesystem tidak cukup.
- Gunakan nilai **publik** VAPID staging untuk build Web. Kunci privat tetap di runtime API.

Job memeriksa tip staging, SHA dan tree checkout sebelum build. Buildx menyertakan SBOM dan provenance OCI. Grype harus lulus sebelum receipt dibuat. Workflow memeriksa visibilitas repo melalui API sebelum mengunggah dua ZIP ke Actions privat. Runner menggunakan izin repositori baca-saja dan memproses satu pasang image per run.

## Verifikasi lokal

Gunakan checkout DIIS yang memuat commit staging terotorisasi dan sesi `gh` milik pemicu build. Simpan dua ZIP dari run dan attempt yang sama tanpa mengubah byte-nya. Jalankan:

```shell
python3 -B infrastructure/deploy/verify-staging-oci-solo.py \
  --revision "$STAGING_SHA" --tree "$STAGING_TREE" \
  --workflow-sha "$REVIEWED_PRIVATE_WORKFLOW_SHA" --run-id "$RUN_ID" --slot "$SLOT" \
  --api-zip "$API_ZIP" --web-zip "$WEB_ZIP"
```

Pemeriksaan mencocokkan blob template, SHA workflow runner, identitas repo privat, aktor, dua job sukses, dan digest ZIP dari API. Berikutnya validator menghitung ulang digest indeks, manifest linux/amd64, config dan setiap blob yang dirujuk, serta memeriksa bahwa scan terikat pada receipt yang sama. Hasilnya adalah bukti build privat `diis-staging-oci-verified-private-build-v1` dan keterangan digest API/Web. Bukti tersebut belum memberi akses ke registry, SSH atau deploy. Jika sumber staging berubah sebelum pemeriksaan selesai, pasangan ditahan.

Verifier menghitung digest sambil menyalin ZIP ke berkas sementara privat yang juga dipakai untuk membaca isinya. Sediakan ruang pada filesystem direktori sementara untuk satu ZIP dan hasil ekstraksinya, ditambah cadangan 64 MiB. Verifier memproses arsip API dan Web bergantian.

Exporter OCI memakai nama lokal `localhost/diis-staging-<komponen>:<release>` agar BuildKit membentuk subject attestation dari digest manifest platform. Nama tersebut berada pada output OCI lokal. Verifier tetap menolak subject kosong atau digest yang tidak merujuk pada manifest platform.

Jalur publikasi resmi tetap memakai persetujuan environment dan receipt rilisnya sendiri. Provenance yang diverifikasi di sini adalah provenance Buildx dalam OCI dan identitas run lewat API GitHub. Attestation OIDC resmi memakai gerbang yang berbeda. Gunakan hasil ini untuk review kandidat sebelum membuka gerbang publikasi apa pun.
