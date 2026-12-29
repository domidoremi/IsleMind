param([string]$Codegen = 'flutter_rust_bridge_codegen')

$ErrorActionPreference = 'Stop'
$mobileRoot = Split-Path -Parent $PSScriptRoot
$generator = (Get-Command $Codegen -CommandType Application -ErrorAction Stop).Source
$version = & $generator --version
if ($LASTEXITCODE -ne 0 -or "$version".Trim() -cne 'flutter_rust_bridge_codegen 2.12.0') {
    throw 'Expected the official flutter_rust_bridge_codegen 2.12.0 executable.'
}

# cargo-expand needs desktop MSVC libraries, even when generating for Android.
# A developer can also invoke this script in an already configured VS developer shell.
if ($IsWindows -and -not ($env:LIB -split ';' | Where-Object {
    $_ -and (Test-Path -LiteralPath (Join-Path $_ 'msvcrt.lib'))
})) {
    $finder = Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe'
    $installs = & $finder -all -products '*' -requires Microsoft.VisualStudio.Component.VC.Tools.x86.x64 -property installationPath
    if ($LASTEXITCODE -ne 0) { throw 'Could not locate the desktop MSVC toolchain.' }
    $selected = $installs | Where-Object {
        $versionFile = Join-Path $_ 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt'
        if (Test-Path -LiteralPath $versionFile) {
            $toolsVersion = (Get-Content -LiteralPath $versionFile -Raw).Trim()
            Test-Path -LiteralPath (Join-Path $_ "VC/Tools/MSVC/$toolsVersion/lib/x64/msvcrt.lib")
        }
    } | Select-Object -First 1
    if (-not $selected) { throw 'Install the MSVC desktop x64 libraries or use a configured developer shell.' }
    & (Join-Path $selected 'Common7/Tools/Launch-VsDevShell.ps1') -HostArch amd64 -Arch amd64 -SkipAutomaticLocation
}

Push-Location -LiteralPath $mobileRoot
try {
    & $generator generate --config-file flutter_rust_bridge.yaml
    if ($LASTEXITCODE -ne 0) { throw 'FRB generation failed.' }
    # The generator runs rustfmt without the workspace edition; normalize once.
    & rustfmt --edition 2024 'rust/crates/mobile-api/src/frb_generated.rs'
    if ($LASTEXITCODE -ne 0) { throw 'Rust formatting failed.' }
} finally {
    Pop-Location
}
