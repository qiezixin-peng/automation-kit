@echo off
chcp 65001 >nul
powershell -NoProfile -ExecutionPolicy Bypass -File "%~dp0local-worker\start-dashboard.ps1" -Background -OpenBrowser
