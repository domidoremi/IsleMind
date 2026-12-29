#requires -Version 7.0
param([ValidateSet('All','Host','Legacy')][string]$Scope = 'All')
$ErrorActionPreference = 'Stop'
$mobile = Split-Path -Parent $PSScriptRoot
function Invoke-Checked([string]$Program, [string[]]$ToolArgs) {
    & $Program @ToolArgs
    if ($LASTEXITCODE -ne 0) { throw "$Program $($ToolArgs -join ' ') failed ($LASTEXITCODE)." }
}

Push-Location -LiteralPath $mobile
try {
    $node = if ($env:RSFL_NODE) { $env:RSFL_NODE } else { (Get-Command node -CommandType Application | Select-Object -First 1).Source }
    $rustVersion = Invoke-Checked rustc @('--version')
    $cargoVersion = Invoke-Checked cargo @('--version')
    $nodeVersion = Invoke-Checked $node @('--version')
    if ($rustVersion -notmatch '^rustc 1\.100\.0 ' -or $cargoVersion -notmatch '^cargo 1\.100\.0 ' -or $nodeVersion -ne 'v24.21.0') {
        throw 'Use Rust/Cargo 1.100.0 and Node 24.21.0; configure the MSVC developer environment on Windows.'
    }
    if ($Scope -ne 'Legacy') {
        if (!$env:FLUTTER_ROOT) { throw 'Set FLUTTER_ROOT to the Flutter 3.50.0 stable SDK.' }
        $flutterName = if ($IsWindows) { 'flutter.bat' } else { 'flutter' }
        $dartName = if ($IsWindows) { 'dart.exe' } else { 'dart' }
        $flutter = Join-Path $env:FLUTTER_ROOT "bin/$flutterName"
        $sdk = (Invoke-Checked $flutter @('--version','--machine') | Out-String) | ConvertFrom-Json
        if ($sdk.frameworkVersion -ne '3.50.0' -or $sdk.dartSdkVersion -ne '3.14.0' -or $sdk.frameworkRevision -ne 'ab2912035e160d9cad6306df307576da6128ebdb') {
            throw 'Expected Flutter 3.50.0 at the pinned framework revision with Dart 3.14.0.'
        }
        $dart = Join-Path $env:FLUTTER_ROOT "bin/cache/dart-sdk/bin/$dartName"
        Invoke-Checked $flutter @('pub','get','--enforce-lockfile')
        Invoke-Checked cargo @('fmt','--manifest-path','rust/Cargo.toml','--all','--check')
        Invoke-Checked $dart @('format','--output=none','--set-exit-if-changed','lib','test')
        Invoke-Checked cargo @('clippy','--manifest-path','rust/Cargo.toml','--workspace','--all-targets','--locked','--','-D','warnings')
        Invoke-Checked cargo @('test','--manifest-path','rust/Cargo.toml','--workspace','--locked')
        # Native replay loads this real cdylib and checks state across distinct Dart processes.
        Invoke-Checked cargo @('build','--manifest-path','rust/Cargo.toml','--locked','-p','mobile-api')
        Invoke-Checked $flutter @('analyze','--no-pub','--fatal-infos')
        Invoke-Checked $flutter @('test','--no-pub','--concurrency=1')
        Invoke-Checked $node @('--test','bench/replay.test.cjs','bench/candidate.test.cjs','bench/deadline-probe.test.cjs','bench/display-capture.test.cjs')
    }
    if ($Scope -ne 'Host') {
        # Deliberately targeted: ordinary cargo test ignores this cross-runtime test.
        Invoke-Checked cargo @('test','--manifest-path','rust/Cargo.toml','--locked','-p','islemind-core','--test','legacy_roundtrip','--','--include-ignored')
        Invoke-Checked $node @('--test','bench/verify-batch-return.test.cjs')
    }
} finally {
    Pop-Location
}
