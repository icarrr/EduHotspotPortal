# EduHotspotPortal (EHP)

**Edu Hotspot Portal (EHP)** adalah aplikasi web berbasis admin panel untuk membantu operator sekolah dalam mengelola akun hotspot pada perangkat MikroTik tanpa perlu akses langsung ke Winbox atau CLI.

## 🎯 Fitur Utama

- ✅ **Dashboard** - Ringkasan kondisi hotspot (total user, online, disabled, new today)
- ✅ **User Management (CRUD)** - Kelola akun hotspot via MikroTik API
- ✅ **Online Sessions Monitoring** - Lihat user yang sedang online + disconnect
- ✅ **Import XLSX** - Import user massal dari file Excel dengan auto-generate password
- ✅ **Reset Password** - Reset password 1 klik
- ✅ **Enable/Disable User** - Aktif/nonaktifkan akun
- ✅ **Search & Helpdesk Mode** - Cari user cepat, aksi cepat
- ✅ **Device Binding (MAC)** - Ikat user ke MAC address tertentu
- ✅ **Expiration** - Tanggal kedaluwarsa user trial, auto-disable
- ✅ **Kontrol jam siswa** - Akses siswa hanya 07:00–14:00 WITA (opsional)
- ✅ **Audit Log** - Lacak aktivitas operator
- ✅ **Role-Based Access Control (RBAC)** - Admin IT, Operator, Siswa
- ✅ **Role-Profile Mapping** - Mapping role ke profile MikroTik
- ✅ **Settings** - Konfigurasi koneksi MikroTik + test connection

## 🏗️ Tech Stack

- **Backend:** Node.js 22 + Express 5
- **Template:** Nunjucks (sintaks kompatibel Jinja2) + Bootstrap 5 dari CDN
- **Database:** Postgres di [Neon](https://neon.tech) (driver `pg`)
- **Hosting:** Vercel (serverless function + Vercel Cron)
- **MikroTik API:** node-routeros
- **Excel:** exceljs

## 📋 Prasyarat

- Node.js 22 (via `nvm`)
- Database Neon (pakai connection string *pooled*)
- MikroTik dengan API aktif (port 8728/8729) yang **bisa dijangkau dari internet**. Vercel tidak bisa mengakses IP lokal seperti `192.168.x.x`; gunakan IP publik/port-forward ke **API-SSL 8729** yang diperketat (lihat [API Connection](#-api-connection-mikrotik)).

## 🚀 Deploy ke Vercel

1. Hubungkan project dan database Neon (Vercel Marketplace → Neon mengisi `DATABASE_URL` otomatis), atau isi `DATABASE_URL` sendiri:
   ```bash
   npx vercel link
   npx vercel integration add neon        # atau: npx vercel env add DATABASE_URL production
   ```
2. Tambahkan environment variable:
   ```bash
   npx vercel env add SECRET_KEY production              # min. 32 karakter acak
   npx vercel env add DEFAULT_ADMIN_PASSWORD production  # password admin pertama
   npx vercel env add CRON_SECRET production             # dipakai Vercel Cron
   ```
3. Deploy:
   ```bash
   npx vercel deploy --prod
   ```
4. Buka URL deploy, lalu login sebagai `admin` dengan `DEFAULT_ADMIN_PASSWORD`. Tabel database dan admin pertama dibuat otomatis pada request pertama.
5. Buka **Settings**, isi koneksi MikroTik, lalu klik **Test Connection** dan **Init Default Profiles**.

### Jadwal otomatis (Vercel Cron)

`vercel.json` memanggil `/api/cron` dua kali sehari: 23:00 UTC (07:00 WITA) dan 06:00 UTC (14:00 WITA). Setiap panggilan menjalankan:
- **Kontrol jam siswa** (jika diaktifkan di Settings): pada jam 07–14 WITA semua user profile `siswa` di-enable; di luar jam itu di-disable dan sesi aktifnya diputus.
- **Expire user trial** yang `expires_at`-nya sudah lewat.

Di plan Hobby, Vercel Cron hanya bisa jalan sekali per hari per job, dan waktunya bisa meleset hingga ~1 jam. Untuk jadwal tiap 5 menit seperti versi Python, pakai plan Pro dan ubah `schedule` menjadi `*/5 * * * *`.

## 💻 Development Lokal

```bash
nvm use 22
npm install
cp .env.example .env    # isi DATABASE_URL (sebaiknya branch Neon terpisah), SECRET_KEY, dll.
npm run dev             # http://localhost:7171
npm test                # butuh DATABASE_URL ke database uji; test menulis data ke DB tersebut
```

### Database uji (Neon test branch)

**Peringatan:** test menulis ke database (membuat schema, membuat ulang operator `op_test`, menghapus `login_attempts`, menimpa setting `mikrotik_host`/`mikrotik_port`). **Jangan pernah** arahkan `DATABASE_URL` test ke database production.

1. Di Neon Console, buat branch baru dari branch production dengan opsi **Schema only** (tanpa data), misalnya `test`.
2. Salin connection string **direct** (bukan pooled, host tanpa `-pooler`) dari branch tersebut.
3. Jalankan test tanpa mengubah `.env`:
   ```bash
   DATABASE_URL='postgresql://…' npm test
   ```

CI (`.github/workflows/test.yml`) menjalankan `npm test` di setiap push dan pull request memakai repo secret `TEST_DATABASE_URL` (isi dengan connection string branch uji di atas, bukan production). PR dari fork tidak mendapat secret sehingga job akan gagal dengan pesan yang jelas.

## 🔐 Login Awal

Username `admin`, password = nilai `DEFAULT_ADMIN_PASSWORD` saat database masih kosong. Login dibatasi 5 kali gagal per IP per 15 menit.

**Peringatan:** gunakan password yang kuat untuk `DEFAULT_ADMIN_PASSWORD`.

## 👥 Role & Akses

| Fitur | Admin IT | Operator | Siswa |
|-------|----------|----------|-------|
| Dashboard | ✅ | ✅ | ✅ |
| User Management | ✅ | ✅ | ❎ |
| Online Sessions | ✅ | ✅ | ❎ |
| Import XLSX | ✅ | ✅ | ❎ |
| Hapus user | ✅ | ❎ | ❎ |
| Audit Logs | ✅ | ❎ | ❎ |
| Operators | ✅ | ❎ | ❎ |
| Settings | ✅ | ❎ | ❎ |

## 📊 Role-Profile Mapping

| Role | MikroTik Profile |
|------|-------------------|
| admin | `admin` |
| guru | `guru` |
| siswa | `siswa` |
| trial | `trial` |

Mapping dapat diatur di menu **Settings** → "Init Default Profiles" atau manual via "Add Mapping".

## 📥 Format Import XLSX

Download template: **User Management** → **Import** → **Download XLSX Template**

| username | nama | role |
|----------|------|------|
| 12345 | Budi Santoso | siswa |
| 67890 | Siti Nurhaliza | guru |
| 11111 | Ahmad Staff | trial |

**Catatan:**
- File `.xlsx` maksimal 5 MB dan 1000 baris
- Password di-generate otomatis dan ditampilkan setelah import selesai
- Username duplikat di-skip otomatis

## 🔧 API Connection (MikroTik)

**Keputusan:** router diakses lewat **API-SSL (8729) yang terbuka ke internet dan diperketat**, dengan sertifikat
router di-*pin* di aplikasi. Vercel tidak punya IP keluar yang tetap, jadi firewall **tidak** bisa membatasi ke
"IP server saja"; keamanannya berasal dari TLS yang diverifikasi, user API minimal, dan rate limit firewall.
Alasan lengkap: [`docs/security-review.md` §5](docs/security-review.md).

### Runbook hardening router (RouterOS v7)

1. **Sertifikat untuk API-SSL** (self-signed, lalu di-pin di aplikasi):
   ```
   /certificate add name=ehp-api common-name=ehp-api days-valid=3650 key-usage=digital-signature,key-encipherment,tls-server
   /certificate sign ehp-api
   /certificate export-certificate ehp-api
   ```
   Unduh `cert_export_ehp-api.crt` dari **Files**, tempel isinya (PEM) ke **Settings → Router certificate**.
   Settings lalu menampilkan SHA-256 yang di-pin; cocokkan dengan `fingerprint` di `/certificate print detail`
   (abaikan titik dua dan huruf besar/kecil). Jika fingerprint berbeda, aplikasi menolak koneksi.
2. **Service:** hanya API-SSL yang hidup; API plaintext dan service lain dimatikan.
   ```
   /ip service disable api,telnet,ftp,www
   /ip service set api-ssl certificate=ehp-api port=8729 disabled=no
   ```
   Di Settings: centang **Use SSL**, port `8729`. Di production aplikasi menolak konek jika SSL tidak aktif.
3. **User API khusus dengan hak minimal** (password acak panjang, tidak dipakai di tempat lain):
   ```
   /user group add name=ehp-api policy=api,read,write
   /user add name=ehp-api group=ehp-api password=<acak-minimal-32-karakter>
   ```
   Tambahkan `sensitive` ke policy hanya jika kolom password hotspot di halaman Users/export harus tetap tampil.
   Jangan isi `address=` pada user: IP Vercel berubah-ubah.
4. **Firewall: batasi percobaan koneksi baru ke 8729** (letakkan di atas rule drop umum pada chain `input`):
   ```
   /ip firewall filter
   add chain=input protocol=tcp dst-port=8729 src-address-list=ehp-api-block action=drop comment="EHP: blocked"
   add chain=input protocol=tcp dst-port=8729 connection-state=new dst-limit=6/1m,6,src-address/1m action=accept comment="EHP: API-SSL rate limited"
   add chain=input protocol=tcp dst-port=8729 connection-state=new action=add-src-to-address-list address-list=ehp-api-block address-list-timeout=1h comment="EHP: over limit"
   add chain=input protocol=tcp dst-port=8729 action=drop comment="EHP: drop rest"
   ```
5. **Update RouterOS** secara rutin (`/system package update check-for-updates`): port API terlihat dari internet.
6. Test koneksi di menu **Settings** → **Test Connection**.

Tanpa sertifikat yang di-pin, aplikasi hanya menerima sertifikat dari CA publik (mis. Let's Encrypt lewat
`/certificate enable-ssl-certificate`) dengan hostname yang cocok. Jangan pernah mematikan verifikasi TLS.

## 📂 Struktur Proyek

```
EduHotspotPortal/
├── api/index.js        # Entry Vercel (semua request non-statis di-rewrite ke sini)
├── src/
│   ├── app.js          # Express app: auth, RBAC, semua route
│   ├── db.js           # Pool Postgres (Neon), skema, hash password, audit
│   ├── mikrotik.js     # Klien MikroTik API
│   ├── tasks.js        # Job terjadwal (jam siswa, expire trial)
│   └── server.js       # Entry lokal (npm run dev)
├── views/              # Template Nunjucks
├── public/static/      # CSS/JS statis (dilayani CDN Vercel)
├── test/app.test.js
├── vercel.json         # Rewrite, cron, bundling views
└── ehp-prd.md          # Product Requirements Document
```

## 🚧‍♂️ Development

### Tambah Operator Baru
1. Login sebagai Admin IT
2. Buka menu **Operators**
3. Klik **Add Operator**
4. Isi username, password, role (admin_it/operator)

## 🤝 Kontribusi

1. Fork repository
2. Buat branch fitur: `git checkout -b feature/nama-fitur`
3. Commit: `git commit -m "Add some feature"`
4. Push: `git push origin feature/nama-fitur`
5. Buat Pull Request

## 📄 License

MIT, lihat [LICENSE](LICENSE).

## 📞 Kontak

- GitHub: [@icarrr](https://github.com/icarrr)
- Issues: [GitHub Issues](https://github.com/icarrr/EduHotspotPortal/issues)

---

**EduHotspotPortal** - Layer abstraction di atas MikroTik 🚀
