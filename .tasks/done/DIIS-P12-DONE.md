# DIIS-P12 · Pantau Ujian dan pratinjau Gradebook

**Status lokal:** DIUJI, menunggu review independen. Basis `6d626230cb8b5a4bee000705bd4da1b68aad9136`.

## Perubahan

- Ujian menampilkan satu monitor aktivitas baca-saja untuk sesi reguler, susulan, dan remedial Guru. Penerimaan, pengerjaan, dan kiriman belum final memakai indikator terpisah. Sesi terjadwal tetap dapat membuka monitor peserta.
- Koreksi dan Program Asesmen memakai pratinjau yang sama sebelum finalisasi ke Gradebook. Server mengecek ulang versi peserta, kiriman, penugasan dan nilai resmi dalam transaksi. Benturan menahan seluruh penyimpanan.
- Alur perbaikan resmi tetap memakai rumus yang berlaku. Nilai dari sumber resmi lain tetap terlindungi dan siswa tanpa kiriman tidak mendapat nilai nol.

## Bukti Runtime

Build Web Windows dan API TypeScript dijalankan dengan Keycloak, Redis, dan PostgreSQL lokal disposable. Chrome desktop dan HP teremulasi memakai akun sintetis. Uji menahan versi lama, pencabutan izin, dan peserta di luar roster. Dua permintaan finalisasi serentak menghasilkan satu simpan dan satu penolakan `409`.

Laporan, tangkapan layar, receipt build dan patch terikat pada kandidat di `output/DIIS-P12-20261208` pada workspace DIIS. Standalone Linux, HP fisik, dan kapasitas 323 siswa berada di luar hasil uji lokal ini.

Langkah berikutnya adalah review independen kandidat. Rekomendasi **GPT-6.2 Sol / high** untuk memeriksa kembali kewenangan baca, pemisahan klasifikasi, dan perlindungan transaksi penilaian. Model dan effort sesi aktual tidak terverifikasi.
