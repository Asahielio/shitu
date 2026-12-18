# Use only on a fresh disposable GitHub Windows runner.
$ErrorActionPreference = 'Stop'
if ($env:GITHUB_ACTIONS -ne 'true' -or $env:RUNNER_ENVIRONMENT -ne 'github-hosted') { throw 'Disposable hosted runner required' }
$setup = (Get-Item dist/Shitu-*-win-x64.exe).FullName
$old = (Get-Item previous.exe).FullName
$root = Join-Path $env:RUNNER_TEMP 'Shitu 安装测试'
$dir = Join-Path $root 'Program'
$exe = Join-Path $dir 'Shitu.exe'
$db = Join-Path $root '收藏'
$env:SHITU_SMOKE_PROFILE = Join-Path $root 'profile'
New-Item -ItemType Directory -Path $root,$db,$env:SHITU_SMOKE_PROFILE | Out-Null
$env:TEST_LIBRARY = $db
function Invoke-Installer([string]$path,[string]$flags,[int]$expected=0) {
  Write-Host "Run $path $flags (expect $expected)"
  $proc = Start-Process -FilePath $path -ArgumentList $flags -PassThru -Wait
  if ($proc.ExitCode -ne $expected) { throw "$path exited $($proc.ExitCode), expected $expected" }
}
function Test-Library {
  node scripts/installed-library.mjs check
  if ($LASTEXITCODE) { throw 'Library verification failed' }
}
function Test-Binary {
  if (!(Test-Path $exe)) { throw 'Missing executable' }
  $installed = (Get-FileHash "$dir/resources/app.asar").Hash
  if ($installed -ne (Get-FileHash 'dist/win-unpacked/resources/app.asar').Hash) { throw 'Wrong installed payload' }
}
Invoke-Installer $old "/S /D=$dir"
if (!(Test-Path $exe)) { throw 'Custom path ignored' }
node scripts/installed-library.mjs seed
if ($LASTEXITCODE) { throw 'Fixture creation failed' }
$sentinel = Join-Path $dir 'sample'
New-Item -ItemType Directory -Path $sentinel | Out-Null
Copy-Item "$db/library.sqlite" $sentinel
Invoke-Installer $setup '/S' 23
if (!(Test-Path "$sentinel/library.sqlite")) { throw 'Embedded library was removed' }
Move-Item $sentinel "$root/rescued"
Invoke-Installer $setup '/S'
Test-Binary
Test-Library
Invoke-Installer $setup '/S'
Test-Binary
Test-Library
$uninstall = (Get-Item "$dir/Uninstall *.exe").FullName
Invoke-Installer $uninstall '/S'
# NSIS can relaunch its uninstaller in TEMP. The parent exits before cleanup.
$deadline = [DateTime]::UtcNow.AddSeconds(60)
while ((Test-Path $dir) -and [DateTime]::UtcNow -lt $deadline) {
  Start-Sleep -Milliseconds 500
}
if (Test-Path $dir) {
  Get-ChildItem -LiteralPath $dir -Force | Select-Object Name,Length
  if ((Test-Path $exe) -or (Get-ChildItem -LiteralPath $dir -Force)) { throw 'Uninstall did not complete' }
}
Write-Host 'Uninstall removed the program. Verifying the library before reinstall.'
Test-Library
Invoke-Installer $setup "/S /D=$dir"
Test-Binary
Test-Library
node scripts/viewer-smoke.mjs $exe
if ($LASTEXITCODE) { throw 'Installed app smoke test failed' }
