# Builds the Akash desktop installer and publishes it as a GitHub Release on
# arakash-developer/akashtv-app-host. Installed apps pick it up as an in-app update.
#   1. Raise "version" in package.json (e.g. 1.0.0 -> 1.0.1)
#   2. npm run release
$ErrorActionPreference = 'Stop'
Set-Location $PSScriptRoot

$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh) { $gh = "$env:USERPROFILE\gh-cli\gh.exe" }
$env:GH_TOKEN = (& $gh auth token --user arakash-developer).Trim()
if (-not $env:GH_TOKEN) { throw 'No GitHub token for arakash-developer. Run: gh auth login' }

$version = (Get-Content package.json -Raw | ConvertFrom-Json).version
Write-Host "Building and publishing Akash $version ..." -ForegroundColor Cyan
npx electron-builder --win --publish always
if ($LASTEXITCODE -ne 0) { throw 'Build failed' }
Write-Host "Done: https://github.com/arakash-developer/akashtv-app-host/releases/tag/v$version" -ForegroundColor Green
