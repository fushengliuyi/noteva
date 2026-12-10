# Noteva desktop (Tauri 2 + Rust) build & smoke-test helper for the GNU toolchain setup.
# Builds a standalone release binary (embedded frontend assets, no dev server needed),
# launches it, verifies the window stays alive, then closes it.
#
# Run from the repository root in PowerShell:
#   powershell -ExecutionPolicy Bypass -File scripts\desktop-smoke.ps1

$ErrorActionPreference = "Stop"
$repo = Split-Path -Parent $PSScriptRoot
$env:Path = "$env:USERPROFILE\.cargo\bin;D:\msys64\mingw64\bin;" + $env:Path

Write-Host "[1/3] cargo build --release --features custom-protocol..."
Push-Location $repo
try {
    cargo build --release --features custom-protocol --manifest-path src-tauri\Cargo.toml
    if ($LASTEXITCODE -ne 0) { throw "cargo build failed with exit code $LASTEXITCODE" }
} finally {
    Pop-Location
}

$exe = Join-Path $repo "src-tauri\target\release\noteva.exe"
if (-not (Test-Path $exe)) { throw "Built binary not found: $exe" }

Write-Host "[2/3] launching standalone desktop shell for smoke test..."
$proc = Start-Process -FilePath $exe -PassThru
Start-Sleep -Seconds 6

$alive = -not $proc.HasExited
$title = ""
if ($alive) {
    $proc.Refresh()
    $title = $proc.MainWindowTitle
}

Write-Host "[3/3] result: alive=$alive windowTitle='$title'"
if (-not $alive) {
    throw "Noteva desktop process exited during smoke test (exit code $($proc.ExitCode))"
}
if ([string]::IsNullOrWhiteSpace($title)) {
    Write-Warning "Process is running but MainWindowTitle is empty; the WebView may still be initializing."
}

Stop-Process -Id $proc.Id -Force
Write-Host "Smoke test finished; desktop process stopped."
