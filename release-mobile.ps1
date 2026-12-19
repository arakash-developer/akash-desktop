# Builds the signed Akash Android APK and publishes it on arakash-developer/akashtv-app-host.
# Installed phone apps find it there and offer the update.
#   1. In android/app/build.gradle raise versionCode (+1) and versionName (e.g. 1.0.1)
#   2. npm run release:mobile
# Needs android/keystore/ (the signing key). Keep a backup of it: without it you can never update the app again.
$ErrorActionPreference = 'Stop'
Set-Location "$PSScriptRoot\android"

$env:JAVA_HOME = 'C:\Program Files\Android\Android Studio\jbr'
$gradle = Get-ChildItem "$env:USERPROFILE\.gradle\wrapper\dists\gradle-8.11.1-bin\*\gradle-8.11.1\bin\gradle.bat" | Select-Object -First 1
& $gradle.FullName assembleRelease -q
if ($LASTEXITCODE -ne 0) { throw 'Android build failed' }

$version = (Select-String -Path app\build.gradle -Pattern "versionName '([^']+)'").Matches[0].Groups[1].Value
$apk = Join-Path $env:TEMP "Akash-$version.apk"
Copy-Item app\build\outputs\apk\release\app-release.apk $apk -Force

$gh = (Get-Command gh -ErrorAction SilentlyContinue).Source
if (-not $gh) { $gh = "$env:USERPROFILE\gh-cli\gh.exe" }
$env:GH_TOKEN = (& $gh auth token --user arakash-developer).Trim()
# --latest=false keeps the desktop release as "Latest" (the desktop updater reads that one)
& $gh release create "android-v$version" $apk -R arakash-developer/akashtv-app-host `
  --title "Akash for Android $version" --notes "Android app $version. Install the APK, or update from inside the app." --latest=false
Write-Host "Done: https://github.com/arakash-developer/akashtv-app-host/releases/tag/android-v$version" -ForegroundColor Green
