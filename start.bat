@echo off
title XenMedia - Offline Video Streaming & Downloader
cd /d "%~dp0"
echo Starting XenMedia server...
start "" http://localhost:3457
node server.js
pause
