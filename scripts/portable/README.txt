XenMedia Portable Main Server (Windows x64)

1. Copy the entire extracted XenMedia folder to a drive with enough free space.
   A file larger than 4 GB requires NTFS/exFAT; FAT32 cannot store the ZIP.
2. Close the old PC's online server before starting the new PC's server.
3. Double-click start-online.bat on the new PC.
4. On first run, sign in to the Vercel account that owns the xenmedia project.
   Vercel CLI and Cloudflare Tunnel are included; Node.js installation is not needed.
5. Wait for: [Auto-Sync] https://xenmedia.vercel.app is now synced ...
6. Open https://xenmedia.vercel.app/ on PC/iPhone. It will use this main server.
   Keep the server window open. Press Ctrl+C to stop it and its tunnel.

start-local.bat runs only the local/LAN server without changing the website.
To verify the transfer before first launch, run verify-package.bat.
Verification reads all files and may take a few minutes.

Your video metadata, Admin PIN and access settings are preserved. Use Admin
with your existing PIN to manage the library.
The included media is private: copy this package through your own storage;
do not upload the package or its media to Vercel or a public file host.
Only web/ (frontend and server URL) is deployed when the tunnel changes.
No Vercel login/token, browser session, or Cloudflare account credentials are included.

The latest online starter becomes the main server. Do not run two online
starters at once, since each would publish its own tunnel URL.
Quick Tunnel URLs change on restart; the backend republishes the new URL.
If sync fails, use the printed tunnel URL directly or frontend/?server=<URL>.
This package contains the filesystem server library, not browser-only IndexedDB
downloads stored inside a PWA's personal vault on another browser/device.

Rollback: stop this copy, restart start-online.bat on the original PC, and
wait for its Auto-Sync success. The original library is never moved or deleted.
Do not overwrite the original library with this copy after editing both.
