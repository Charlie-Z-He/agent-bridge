@echo off
rem claude_queue_bin of the managed channel: passes its arguments and stdin to agent-bridge claude-queue
rem and returns its exit code unchanged (75 / 0 / 2 / 1, see src/claude-queue.js).
node "%~dp0agent-bridge.js" claude-queue %*
exit /b %ERRORLEVEL%
