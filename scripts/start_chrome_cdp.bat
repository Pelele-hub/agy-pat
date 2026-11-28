@echo off
echo Starting Google Chrome connected to Google Flow Project on port 9333...
start "" "C:\Program Files\Google\Chrome\Application\chrome.exe" --remote-debugging-port=9333 --user-data-dir="C:\Users\majji\.flow-mcp\chrome-profile" --start-maximized "https://flow.google.com/project/76fe10ae-3a20-430a-8dd3-46604e2b0c27?hl=en"
echo Google Flow Project Chrome launched on port 9333.
