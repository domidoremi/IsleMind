#requires -Version 7.3
<#
.SYNOPSIS
Build or verify the internal ARM64 Android APK. Never installs it on a device.
.EXAMPLE
./tool/build-android.ps1 -Mode release
.EXAMPLE
./tool/build-android.ps1 -Mode release -VerifyApk ./build/app/outputs/flutter-apk/app-arm64-v8a-release.apk
#>
[CmdletBinding(DefaultParameterSetName='Build')]
param(
    [ValidateSet('release','debug','profile')][string]$Mode = 'release',
    [Parameter(ParameterSetName='Verify', Mandatory)][string]$VerifyApk,
    [Parameter(ParameterSetName='Build')][switch]$RustOnly,
    [Parameter(ParameterSetName='Build')][string]$RustToolchain = 'stable',
    [Parameter(ParameterSetName='Build')][string]$FlutterRoot = $env:FLUTTER_ROOT,
    [string]$JavaHome = $env:JAVA_HOME,
    [string]$AndroidSdk = $env:ANDROID_HOME
)
$ErrorActionPreference = 'Stop'
if (-not $IsWindows) { throw 'This build entry point currently supports Windows hosts.' }
$modeName = $Mode.ToLowerInvariant()
$mobile = Split-Path -Parent $PSScriptRoot
$rust = Join-Path $mobile 'rust'
$target = 'aarch64-linux-android'
$abi = 'arm64-v8a'
$library = 'libislemind_mobile_api.so'
$package = 'com.islemind.rsfl'
$ndkRevision = '28.2.13676358'

function Need-File([string]$path) {
    if (-not $path -or -not (Test-Path -LiteralPath $path -PathType Leaf)) { throw "Required file not found: $path" }
    (Get-Item -LiteralPath $path).FullName
}
function Invoke-Checked([string]$exe, [string[]]$arguments) {
    & $exe @arguments
    if ($LASTEXITCODE -ne 0) { throw "$(Split-Path -Leaf $exe) failed (exit $LASTEXITCODE)." }
}
# Do not extract APK contents to disk. Check every ELF64 PT_LOAD header, including
# virtual/file offset congruence. A missing program table is not a passing ELF.
function Assert-Arm64Elf($entry) {
    $stream = $entry.Open()
    try {
        $header = [byte[]]::new(64); $stream.ReadExactly($header)
        if ([BitConverter]::ToUInt32($header,0) -ne 0x464c457f -or $header[4] -ne 2 -or $header[5] -ne 1 -or
            [BitConverter]::ToUInt16($header,16) -ne 3 -or [BitConverter]::ToUInt16($header,18) -ne 183) { throw "Not an ARM64 ELF shared object: $($entry.FullName)" }
        $offset = [BitConverter]::ToUInt64($header,32)
        $size = [BitConverter]::ToUInt16($header,54); $count = [BitConverter]::ToUInt16($header,56)
        if ($offset -lt 64 -or $offset -gt 1MB -or $size -ne 56 -or $count -eq 0 -or $count -gt 4096) { throw "Invalid ELF program header table: $($entry.FullName)" }
        if ($offset -gt 64) { $stream.ReadExactly([byte[]]::new([int]$offset - 64)) }
        $program = [byte[]]::new($size); $loads = 0
        for ($i = 0; $i -lt $count; $i++) {
            $stream.ReadExactly($program)
            if ([BitConverter]::ToUInt32($program,0) -ne 1) { continue }
            $loads++
            $align = [BitConverter]::ToUInt64($program,48)
            if ($align -lt 16384 -or ($align -band ($align - 1)) -ne 0 -or
                ([BitConverter]::ToUInt64($program,8) % $align) -ne ([BitConverter]::ToUInt64($program,16) % $align)) {
                throw "PT_LOAD is not 16-KiB compatible: $($entry.FullName)"
            }
        }
        if ($loads -eq 0) { throw "No ELF PT_LOAD segments: $($entry.FullName)" }
    } finally { $stream.Dispose() }
}
function Test-Apk([string]$path) {
    $apk = Need-File $path
    $bin = Join-Path $AndroidSdk 'build-tools/36.0.0'
    $aapt = Need-File (Join-Path $bin 'aapt.exe'); $zipalign = Need-File (Join-Path $bin 'zipalign.exe')
    $signer = Need-File (Join-Path $bin 'apksigner.bat')
    $metadata = @(Invoke-Checked $aapt @('dump','badging',$apk))
    if (-not ($metadata -cmatch "^package: name='$([regex]::Escape($package))'")) { throw "Unexpected Android application ID; expected $package." }
    if ($modeName -eq 'release' -and ($metadata -match '^application-debuggable')) { throw 'Release APK is debuggable.' }
    $manifest = @(Invoke-Checked $aapt @('dump','xmltree',$apk,'AndroidManifest.xml'))
    $ruleRef = @($manifest | ForEach-Object { if ($_ -cmatch '^\s*A: android:dataExtractionRules\([^)]*\)=@(0x[0-9a-f]+)$') { $Matches[1] } })
    if (-not ($manifest -cmatch '^\s*A: android:allowBackup\([^)]*\)=\(type 0x12\)0x0$') -or $ruleRef.Count -ne 1) {
        throw 'APK must opt out of automatic cloud backup and declare explicit device-transfer rules.'
    }
    # Resource shrinking can rename the XML file. Follow the actual manifest
    # reference, not a source-tree path, and do not silently accept an override.
    $resources = @(Invoke-Checked (Need-File (Join-Path $bin 'aapt2.exe')) @('dump','resources',$apk))
    $mapping = @($resources | Select-String -CaseSensitive -Pattern "^\s*resource $($ruleRef[0]) xml/\S+$" -Context 0,2)
    if ($mapping.Count -ne 1 -or $mapping[0].Context.PostContext.Count -lt 1 -or
        ($mapping[0].Context.PostContext.Count -gt 1 -and $mapping[0].Context.PostContext[1] -match '^\s+\(') -or
        $mapping[0].Context.PostContext[0] -cnotmatch '^\s*\(\) \(file\) (res/[\w./-]+\.xml) type=XML$') { throw 'Expected a single default device-transfer rules resource.' }
    $rulesPath = $Matches[1]
    $rules = (Invoke-Checked $aapt @('dump','xmltree',$apk,$rulesPath)) -join "`n"
    $domains = @([regex]::Matches($rules, '(?m)^    E: exclude[^\n]*\n      A: domain="([a-z_]+)"[^\n]*\n      A: path="\."') |
        ForEach-Object { $_.Groups[1].Value } | Sort-Object)
    $requiredDomains = @('database','device_database','device_file','device_root','device_sharedpref','external','file','root','sharedpref')
    if ($rules -cnotmatch '(?m)^E: data-extraction-rules[^\n]*\n  E: device-transfer' -or
        [regex]::Matches($rules,'(?m)^\s*E:').Count -ne (2 + $requiredDomains.Count) -or
        (Compare-Object $requiredDomains $domains)) { throw 'Packaged phone-to-phone transfer rules must exclude every app storage domain.' }
    $permissions = @($metadata | ForEach-Object { if ($_ -cmatch "^uses-permission[^:]*: name='([^']+)'" ) { $Matches[1] } } | Sort-Object -Unique)
    $allowed = @( "$package.DYNAMIC_RECEIVER_NOT_EXPORTED_PERMISSION", 'android.permission.INTERNET' )
    if ('android.permission.INTERNET' -cnotin $permissions) { throw 'The Magpie transport requires INTERNET.' }
    foreach ($permission in $permissions) { if ($permission -cnotin $allowed) { throw "Unexpected Android permission: $permission" } }
    $certs = @(Invoke-Checked $signer @('verify','--print-certs',$apk))
    $signers = @($certs | Where-Object { $_ -match '^Signer #\d+ certificate DN:' })
    if ($signers.Count -ne 1 -or $signers[0] -notmatch '\bCN=Android Debug(?:,|$)') { throw 'Expected exactly one Android development certificate. No production signature is accepted.' }
    $alignment = @(Invoke-Checked $zipalign @('-c','-P','16','-v','4',$apk))
    $archive = [IO.Compression.ZipFile]::OpenRead($apk)
    try {
        $entries = @($archive.Entries | Where-Object { $_.FullName -cmatch '^lib/[^/]+/[^/]+\.so$' })
        $names = @($entries | ForEach-Object FullName)
        $required = @($library,'libflutter.so'); if ($modeName -ne 'debug') { $required += 'libapp.so' }
        foreach ($name in $required) { if ("lib/$abi/$name" -cnotin $names) { throw "Missing native library: $name" } }
        if (@($names | Sort-Object -CaseSensitive -Unique).Count -ne $names.Count) { throw 'Duplicate APK native-library entries.' }
        foreach ($entry in $entries) {
            if (-not $entry.FullName.StartsWith("lib/$abi/",[StringComparison]::Ordinal)) { throw "Undeclared native ABI: $($entry.FullName)" }
            $entryLine = '^\s*\d+\s+' + [regex]::Escape($entry.FullName) + '\s+\(OK\)\s*$'
            if (-not ($alignment -cmatch $entryLine)) { throw "Expected an uncompressed, 16-KiB-aligned ZIP entry: $($entry.FullName)" }
            Assert-Arm64Elf $entry
        }
    } finally { $archive.Dispose() }
    [pscustomobject]@{ Apk=$apk; SHA256=(Get-FileHash -LiteralPath $apk -Algorithm SHA256).Hash; Package=$package; Signing='development'; NativeLibraries=$names -join ', '; Permissions=$permissions -join ', '; PageAlignment='16 KiB (ELF + uncompressed ZIP)' }
}

if ([string]::IsNullOrWhiteSpace($AndroidSdk)) { throw 'Set ANDROID_HOME or pass -AndroidSdk.' }
if ([string]::IsNullOrWhiteSpace($JavaHome) -or -not (Test-Path -LiteralPath (Join-Path $JavaHome 'bin/java.exe'))) { throw 'Set JAVA_HOME or pass -JavaHome pointing to a working JDK.' }
$saved = @{}
function Set-BuildEnv([string]$name, [string]$value) {
    if (-not $saved.ContainsKey($name)) { $saved[$name] = [Environment]::GetEnvironmentVariable($name) }
    [Environment]::SetEnvironmentVariable($name,$value)
}
try {
    Set-BuildEnv JAVA_HOME $JavaHome; Set-BuildEnv ANDROID_HOME $AndroidSdk
    if ($PSCmdlet.ParameterSetName -eq 'Verify') { Test-Apk $VerifyApk; return }
    if ([string]::IsNullOrWhiteSpace($FlutterRoot)) { throw 'Set FLUTTER_ROOT or pass -FlutterRoot.' }
    $flutter = Need-File (Join-Path $FlutterRoot 'bin/flutter.bat')
    $versionFile = Need-File (Join-Path $FlutterRoot 'bin/cache/flutter.version.json')
    $flutterVersion = Get-Content -Raw -LiteralPath $versionFile | ConvertFrom-Json
    if ($flutterVersion.frameworkVersion -cne '3.50.0' -or $flutterVersion.frameworkRevision -cne 'ab2912035e160d9cad6306df307576da6128ebdb') { throw 'M0 requires Flutter 3.50.0 stable (ab2912035e16).' }
    $ndk = Join-Path $AndroidSdk "ndk/$ndkRevision"
    if (-not (Select-String -LiteralPath (Need-File (Join-Path $ndk 'source.properties')) -Pattern '^Pkg\.Revision\s*=\s*28\.2\.13676358\s*$')) { throw "M0 requires NDK $ndkRevision." }
    $llvm = Join-Path $ndk 'toolchains/llvm/prebuilt/windows-x86_64/bin'
    $clang = Need-File (Join-Path $llvm 'clang.exe')
    $rustup = if ($env:CARGO_HOME -and (Test-Path -LiteralPath (Join-Path $env:CARGO_HOME 'bin/rustup.exe'))) { Join-Path $env:CARGO_HOME 'bin/rustup.exe' } else { (Get-Command rustup -CommandType Application -ErrorAction Stop).Source }
    $version = @(Invoke-Checked $rustup @('run',$RustToolchain,'rustc','--version'))
    if (-not ($version -cmatch '^rustc 1\.100\.0\s+\(0ef1bc386\b')) { throw 'M0 requires rustc 1.100.0 (0ef1bc386). Select its installed rustup toolchain via -RustToolchain.' }
    $installed = @(Invoke-Checked $rustup @('target','list','--installed','--toolchain',$RustToolchain))
    if ($target -cnotin $installed) { throw "Run rustup target add --toolchain $RustToolchain $target first." }
    if ($env:CARGO_ENCODED_RUSTFLAGS -or $env:RUSTFLAGS) { throw 'Global Rust flags would override the Android target flags; use a clean build process.' }
    Set-BuildEnv CARGO_TARGET_AARCH64_LINUX_ANDROID_LINKER $clang
    Set-BuildEnv CARGO_TARGET_AARCH64_LINUX_ANDROID_RUSTFLAGS '-C link-arg=--target=aarch64-linux-android24 -C link-arg=-Wl,-z,max-page-size=16384'
    Set-BuildEnv CC_aarch64_linux_android (Need-File (Join-Path $llvm 'aarch64-linux-android24-clang.cmd'))
    Set-BuildEnv AR_aarch64_linux_android (Need-File (Join-Path $llvm 'llvm-ar.exe'))
    # Cargo runs proc-macro/build scripts on the Windows host. Some side-by-side
    # VS installations have link.exe but no desktop CRT (LNK1104: msvcrt.lib).
    if (-not ($env:LIB -split ';' | Where-Object { $_ -and (Test-Path -LiteralPath (Join-Path $_ 'msvcrt.lib')) })) {
        $finder = Need-File (Join-Path ${env:ProgramFiles(x86)} 'Microsoft Visual Studio/Installer/vswhere.exe')
        $installations = @(Invoke-Checked $finder @('-all','-products','*','-requires','Microsoft.VisualStudio.Component.VC.Tools.x86.x64','-property','installationPath'))
        $msvc = $installations | ForEach-Object {
            $versionTxt = Join-Path $_ 'VC/Auxiliary/Build/Microsoft.VCToolsVersion.default.txt'
            if (Test-Path -LiteralPath $versionTxt) { Join-Path $_ ('VC/Tools/MSVC/' + (Get-Content -LiteralPath $versionTxt -Raw).Trim()) }
        } | Where-Object { Test-Path -LiteralPath (Join-Path $_ 'lib/x64/msvcrt.lib') } | Select-Object -First 1
        $kitsRoot = (Get-ItemProperty -LiteralPath 'HKLM:\SOFTWARE\Microsoft\Windows Kits\Installed Roots').KitsRoot10
        $kits = Get-ChildItem -LiteralPath (Join-Path $kitsRoot 'Lib') -Directory | Where-Object {
            $_.Name -match '^\d+(\.\d+){3}$' -and (Test-Path -LiteralPath (Join-Path $_.FullName 'um/x64/kernel32.lib')) -and (Test-Path -LiteralPath (Join-Path $_.FullName 'ucrt/x64/ucrt.lib'))
        } | Sort-Object { [version]$_.Name } -Descending | Select-Object -First 1
        if (-not $msvc -or -not $kits) { throw 'Install MSVC desktop x64 libraries and Windows SDK, or use a configured x64 developer shell.' }
        $hostBin = Join-Path $msvc 'bin/Hostx64/x64'
        Set-BuildEnv CARGO_TARGET_X86_64_PC_WINDOWS_MSVC_LINKER (Need-File (Join-Path $hostBin 'link.exe'))
        Set-BuildEnv LIB ((@((Join-Path $msvc 'lib/x64'),(Join-Path $kits.FullName 'um/x64'),(Join-Path $kits.FullName 'ucrt/x64'),$env:LIB) | Where-Object { $_ }) -join ';')
        Set-BuildEnv Path "$hostBin;$env:Path"
    }
    Set-BuildEnv CARGO_BUILD_JOBS '2'
    $null = Need-File (Join-Path $rust 'Cargo.lock')
    $out = Join-Path $rust 'target'
    $sourceSets = Join-Path $mobile 'android/app/src'
    $legacy = Join-Path $sourceSets "main/jniLibs/$abi/$library"
    if (Test-Path -LiteralPath $legacy) { throw "Legacy shared JNI library found: $legacy. Verify it is an old generated copy, then remove that file before building." }
    $cargoArgs = @('run',$RustToolchain,'cargo','build','--locked','--manifest-path',(Need-File (Join-Path $rust 'Cargo.toml')),'--target-dir',$out,'-p','mobile-api','--target',$target,'--jobs','2')
    $cargoProfile = 'debug'; if ($modeName -ne 'debug') { $cargoProfile = 'release'; $cargoArgs += '--release' }
    Invoke-Checked $rustup $cargoArgs
    $source = Need-File (Join-Path $out "$target/$cargoProfile/$library")
    $jni = Join-Path $sourceSets "$modeName/jniLibs/$abi"; $null = [IO.Directory]::CreateDirectory($jni)
    Copy-Item -LiteralPath $source -Destination (Join-Path $jni $library) -ErrorAction Stop
    if ($RustOnly) { Get-Item -LiteralPath (Join-Path $jni $library) | Select-Object FullName,Length; return }
    Push-Location -LiteralPath $mobile
    try {
        $null = Need-File (Join-Path $mobile 'pubspec.lock')
        Invoke-Checked $flutter @('pub','get','--enforce-lockfile')
        Invoke-Checked $flutter @('build','apk',"--$modeName",'--target-platform','android-arm64','--split-per-abi','--no-pub')
        Test-Apk (Join-Path $mobile "build/app/outputs/flutter-apk/app-arm64-v8a-$modeName.apk")
    } finally { Pop-Location }
} finally {
    foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key,$saved[$key]) }
}
