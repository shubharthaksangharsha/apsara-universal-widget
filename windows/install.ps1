# Apsara Assistant — Windows 10/11 Installer
# Run in PowerShell: Set-ExecutionPolicy -Scope Process Bypass; .\windows\install.ps1

$ErrorActionPreference = "Stop"

$RepoDir = (Resolve-Path (Join-Path $PSScriptRoot "..")).Path
$BackendDir = Join-Path $RepoDir "backend"
$AppDir = Join-Path $RepoDir "apsara-widget-app"
$ConfigDir = Join-Path $env:USERPROFILE ".config\apsara-widget"
$EnvFile = Join-Path $ConfigDir "env"

Write-Host "==> Checking Node.js..." -ForegroundColor Cyan
if (-not (Get-Command node -ErrorAction SilentlyContinue)) {
    if (Get-Command winget -ErrorAction SilentlyContinue) {
        Write-Host "Installing Node.js LTS via winget..."
        winget install --id OpenJS.NodeJS.LTS --accept-package-agreements --accept-source-agreements
    } else {
        throw "Node.js 20+ is required. Install from https://nodejs.org and re-run."
    }
}

Write-Host "==> Installing backend dependencies..." -ForegroundColor Cyan
Push-Location $BackendDir
npm install --no-audit --no-fund
Pop-Location

Write-Host "==> Installing Electron widget dependencies..." -ForegroundColor Cyan
Push-Location $AppDir
npm install --no-audit --no-fund
Pop-Location

if (-not (Test-Path $ConfigDir)) {
    New-Item -ItemType Directory -Path $ConfigDir -Force | Out-Null
}
if (-not (Test-Path $EnvFile)) {
    $Key = Read-Host "Enter your GEMINI_API_KEY (or press Enter to set later)"
    if ($Key) {
        "GEMINI_API_KEY=$Key" | Set-Content -Path $EnvFile -Encoding UTF8
    } else {
        "GEMINI_API_KEY=your_gemini_api_key_here" | Set-Content -Path $EnvFile -Encoding UTF8
    }
}

Write-Host "==> Creating Desktop & Start Menu shortcuts..." -ForegroundColor Cyan
$WshShell = New-Object -ComObject WScript.Shell
$LauncherCmd = "-NoProfile -ExecutionPolicy Bypass -File `"$RepoDir\run-all.ps1`""
foreach ($LinkPath in @(
    (Join-Path $env:USERPROFILE "Desktop\Apsara Assistant.lnk"),
    (Join-Path $env:APPDATA "Microsoft\Windows\Start Menu\Programs\Apsara Assistant.lnk")
)) {
    $Shortcut = $WshShell.CreateShortcut($LinkPath)
    $Shortcut.TargetPath = "powershell.exe"
    $Shortcut.Arguments = $LauncherCmd
    $Shortcut.WorkingDirectory = $RepoDir
    $Shortcut.Description = "Apsara AI Voice & Desktop Assistant"
    $Shortcut.Save()
}

Write-Host "`nApsara Assistant installed for Windows!" -ForegroundColor Green
Write-Host "  - Launch via Desktop shortcut 'Apsara Assistant' or .\run-all.ps1"
Write-Host "  - Build standalone .exe installer: cd apsara-widget-app && npm run dist"
