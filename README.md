# Latihan Soal UKNPDPD

## Pemasangan di Vercel

1. Hubungkan folder proyek ini ke proyek Vercel yang sudah ada, `ruang-soal`. Gunakan deployment dari source melalui Git atau Vercel CLI agar fungsi `api-bank.mjs` ikut dibangun.
2. Buat Vercel Blob dengan akses **Private**, lalu hubungkan ke proyek untuk lingkungan Production dan, bila ingin menguji di sana, Preview. Vercel menambahkan variabel `BLOB_READ_WRITE_TOKEN`.
3. Tambahkan variabel lingkungan sensitif `ADMIN_KEY` pada lingkungan yang sama. Pakai nilai acak minimal 20 karakter dan simpan di pengelola kata sandi.
4. Deploy versi ini, lalu periksa bahwa `/api/bank` mengembalikan JSON sebelum menerbitkannya ke domain utama.

## Mengimpor soal

1. Buka **Admin** di bagian bawah homepage.
2. Pilih **Buat paket baru** atau pilih paket yang sudah ada. Masukkan kunci admin.
3. Tulis satu soal atau gunakan template CSV maupun lembar pertama file XLSX. Tulis kunci sebagai huruf A–E dan isi alasan untuk setiap opsi. Pembahasan umum boleh kosong.
4. Tekan **Terbitkan soal**. Perubahan muncul saat homepage dibuka atau dimuat ulang. Mengulangi impor yang sama tidak menambah baris lagi.
5. Untuk menghapus soal, pilih paketnya dan tekan **Hapus** di samping soal. Hasil yang sudah tersimpan dapat tetap menampilkan pembahasan sebelumnya.

Paket 1–3 bawaan berisi materi dummy. Progres peserta tetap menggunakan penyimpanan browser berdasarkan username.

