$ErrorActionPreference = 'Stop'
$root = Join-Path $env:RUNNER_TEMP 'lyra-installed'
$exe = Join-Path $root 'Lyra.exe'
$remove = Join-Path $root 'uninstall.exe'
function Run-Setup($path, $arguments) {
    $process = Start-Process -FilePath $path -ArgumentList $arguments -PassThru
    if (-not $process.WaitForExit(120000)) { throw 'Setup timed out' }
    if ($process.ExitCode -ne 0) { throw "Setup exit code $($process.ExitCode)" }
}
function Stop-TestPlayer {
    Get-Process -Name Lyra -ErrorAction SilentlyContinue |
        Where-Object { $_.Path -eq $exe } | Stop-Process -Force
    Start-Sleep 2
}
try {
    if (Test-Path $root) { throw 'Expected a clean installation' }
    $files = @(Get-ChildItem "$env:RUNNER_TEMP\installer" -Filter '*-setup.exe')
    if ($files.Count -ne 1) { throw 'Expected one installer' }
    $setup = $files[0].FullName
    $hash = (Get-FileHash $setup).Hash.ToLowerInvariant()
    if ((Get-Content "$setup.sha256" -Raw).Trim() -ne "$hash  $($files[0].Name)") { throw 'Digest mismatch' }
    Write-Host "::notice::PASS SHA256 $hash"
    Run-Setup $setup @('/S', "/D=$root")
    if (!(Test-Path $exe) -or !(Test-Path $remove)) { throw 'Missing application or uninstaller' }
    $bytes = [IO.File]::ReadAllBytes($exe)
    if ([BitConverter]::ToUInt16($bytes, [BitConverter]::ToInt32($bytes,60)+4) -ne 0x8664) { throw 'Expected AMD64' }
    Write-Host '::notice::PASS NSIS silent installation and AMD64 executable'
    $rule = New-NetFirewallRule -DisplayName 'Lyra acceptance offline' -Program $exe -Direction Outbound -Action Block -Profile Any
    $env:WEBVIEW2_ADDITIONAL_BROWSER_ARGUMENTS = '--remote-debugging-port=9222 --remote-debugging-address=127.0.0.1 --disable-gpu'
    $env:WEBVIEW2_USER_DATA_FOLDER = "$env:RUNNER_TEMP\lyra-webview"
    $app = Start-Process $exe -PassThru
    Start-Sleep 3
    if ($app.HasExited) { throw "Lyra exited early: $($app.ExitCode)" }
    ./scripts/windows-meter.ps1

    Stop-TestPlayer
    $app = Start-Process $exe -PassThru
    node "$env:RUNNER_TEMP\probe\windows-playback.mjs" --restart
    if ($LASTEXITCODE -ne 0) { throw 'Restart probe failed' }
} catch {
    Write-Host "::error::Installation or launch line $($_.InvocationInfo.ScriptLineNumber): $($_.Exception.Message)"
    throw
} finally {
    Stop-TestPlayer
    if ($rule) { Remove-NetFirewallRule -Name $rule.Name }
    if (Test-Path $remove) {
        Run-Setup $remove '/S'
        for ($i = 0; $i -lt 30 -and (Test-Path $exe); $i++) { Start-Sleep 1 }
        if (Test-Path $exe) { Write-Host '::error::Lyra.exe remains after uninstall'; throw 'Uninstall failed' }
        Write-Host '::notice::PASS silent uninstall removed Lyra.exe'
    }
}
