@echo off
rem printer-mcp HTTP server (Memosy winagent + timelapse recorder). Started by the logon task.
cd /d "%~dp0.."
node src\mcp.ts --http >> "%LOCALAPPDATA%\printer-mcp.log" 2>&1
