<p align="center">
  <img src="public/logo.svg" alt="XenMedia Logo" width="84" height="84" />
</p>

<h1 align="center">XenMedia v1.1</h1>
<p align="center">
  <strong>Dual-Mode Offline Video Streaming &amp; YouTube / M3U8 Downloader</strong><br/>
  PC Portable Server (<code>D:\xenmediasort\server.exe</code>) · Web PWA (IndexedDB Offline Vault) · In-App Browser M3U8 Sniffer · Admin Vault
</p>

---

## โหมดการทำงาน 2 แบบ (สไตล์ xenhwa.vercel.app)

1. **`💾 ออฟไลน์ส่วนตัว (เครื่องนี้)`** — เก็บวิดีโอ โปสเตอร์ ประวัติการดู และคลังซ่อน Admin ไว้ใน **IndexedDB** บนเบราว์เซอร์/มือถือของเครื่องที่ใช้โดยตรง เปิดดูได้แม้ปิด PC หรือไม่มีเน็ต (รองรับกดดึงวิดีโอจาก PC เก็บลงเครื่องนี้ หรือกดนำเข้าไฟล์วิดีโอในเครื่องเอง)
2. **`🖥️ เซิร์ฟเวอร์หลัก (PC / Local Database)`** — เชื่อมต่อกับ `D:\xenmediasort\server.exe` (Local, LAN, หรือ Cloudflare Tunnel) เพื่อดูคลังฐานข้อมูลรวมบน PC, โหลด YouTube/Playlist/M3U8, ใช้เบราว์เซอร์ในตัวแอปข้ามโฆษณาจับ `.m3u8`, และดึงวิดีโอเก็บลงเครื่องส่วนตัว

---

## การพกพาฐานข้อมูลไปรันที่เครื่องอื่น (`D:\xenmediasort`)

โฟลเดอร์ `D:\xenmediasort` เป็นแพ็กเกจแบบ **Portable สมบูรณ์**:
- `server.exe` — ตัวรัน Local Server เดี่ยวๆ (Node.js SEA ฝังหน้าเว็บครบ ไม่ต้องลง Node.js ที่เครื่องอื่น) อ่านฐานข้อมูลจากโฟลเดอร์เดียวกับที่ไฟล์วางอยู่โดยอัตโนมัติ
- `start-local.bat` — ดับเบิลคลิกเปิด Local Server (`http://localhost:3457`) ทันที
- `start-online.bat` — เปิด `server.exe` พร้อม Cloudflare Tunnel สำหรับเชื่อมต่อจากหน้าเว็บ Vercel หรือมือถือ
- `cloudflared.exe` & `extension/` — พกพาไปพร้อมโฟลเดอร์ฐานข้อมูลได้เลย
- *(เสริม)* หากเครื่องปลายทางไม่มี `yt-dlp` / `ffmpeg` สามารถวาง `yt-dlp.exe`, `ffmpeg.exe`, `ffprobe.exe` ไว้ใน `D:\xenmediasort\bin\` ระบบจะเรียกใช้ให้อัตโนมัติ

---

## คำสั่งสำหรับพัฒนา / Build / Deploy

```bash
# 1. รันโหมดพัฒนา
npm install
npm start

# 2. สร้าง portable server.exe และอัปเดตไปที่ D:\xenmediasort
npm run build:exe

# 3. ทดสอบระบบ End-to-End
npm test

# 4. Deploy หน้าเว็บขึ้น Vercel (รองรับ vercel.json แล้ว)
# ชี้ outputDirectory ไปที่ public/ (เหมือน xenhwa.vercel.app)
```

รหัส Admin เริ่มต้น: `286650` (รหัสเดียวกับ XenHwa ปรับได้ใน `config.json`)

## Portable YouTube download troubleshooting

See [the portable download repair notes](docs/portable-youtube-download-repair.md) for the verified missing-episode recovery, runtime packaging changes, and rollback steps.
