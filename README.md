# Latihan Soal UKNPDPD

## Pemasangan di Vercel

1. Hubungkan folder proyek ini ke proyek Vercel yang sudah ada, `ruang-soal`. Gunakan deployment dari source melalui Git atau Vercel CLI agar fungsi `api-bank.mjs` ikut dibangun.
2. Buat Vercel Blob dengan akses **Private**, lalu hubungkan ke proyek untuk lingkungan Production dan, bila ingin menguji di sana, Preview. Vercel menambahkan variabel `BLOB_READ_WRITE_TOKEN`.
3. Tambahkan variabel lingkungan sensitif `ADMIN_KEY` pada lingkungan yang sama. Pakai nilai acak minimal 20 karakter dan simpan di pengelola kata sandi.
4. Deploy versi ini, lalu periksa bahwa `/api/bank` mengembalikan JSON sebelum menerbitkannya ke domain utama.

## Mengimpor soal

1. Buka **Admin** di bagian bawah homepage.
2. Pilih **Buat paket baru** atau pilih paket yang sudah ada. Masukkan kunci admin.
3. Unggah file Excel .xlsx yang mengikuti template. Isi lembar pertama dengan kunci A–E dan alasan untuk tiap opsi. Pembahasan umum boleh kosong.
4. Tekan **Unggah dan terbitkan**. Perubahan muncul saat homepage dibuka atau dimuat ulang. Mengulangi impor yang sama tidak menambah baris lagi.
5. Untuk menghapus soal, pilih paketnya dan tekan **Hapus** di samping soal. Hasil yang sudah tersimpan dapat tetap menampilkan pembahasan sebelumnya.

Progres peserta tersimpan di browser berdasarkan username.

