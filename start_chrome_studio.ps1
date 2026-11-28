# start_chrome_studio.ps1
$chromePath = "C:\Program Files\Google\Chrome\Application\chrome.exe"
$url = "https://flow.google.com/project/76fe10ae-3a20-430a-8dd3-46604e2b0c27?hl=en"
$profileDir = "C:\Users\majji\.flow-mcp\chrome-profile"

Write-Host "Starting Chrome Studio connected to Google Flow Project..." -ForegroundColor Cyan
Start-Process -FilePath $chromePath -ArgumentList "--remote-debugging-port=9333", "--user-data-dir=`"$profileDir`"", "--start-maximized", "--no-first-run", "--no-default-browser-check", "`"$url`""
