[CmdletBinding()]
param(
    [Parameter(Mandatory)][ValidateSet('image','build','android','test','windows-test','generate','check','apk','native','run','report','android-test')][string]$Task,
    [string]$Container = 'islemind-desktop-link-repro',
    [string]$Serial,
    [string]$RunDirectory = "$PSScriptRoot/../target/offline-run",
    [switch]$OpenSettings
)
$ErrorActionPreference = 'Stop'
if ($PSVersionTable.PSVersion.Major -lt 7) { throw 'PowerShell 7 is required.' }
$root = (Resolve-Path -LiteralPath "$PSScriptRoot/..").Path
$repository = (Resolve-Path -LiteralPath "$root/../..").Path
$binaries = Join-Path $root 'target/offline-current'
function Native([string]$Exe, [string[]]$Arguments) {
    & $Exe @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Exe failed ($LASTEXITCODE)." }
}
function Linux([string[]]$Arguments) { Native 'docker' (@('exec','-e','ANDROID_NDK_HOME=/opt/android-ndk-r28c','-e','CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc','-e','CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc',$Container) + $Arguments) }
function Copy-Artifact([string]$From, [string]$To) {
    [IO.Directory]::CreateDirectory((Split-Path -Parent $To)) | Out-Null
    Native 'docker' @('cp',"${Container}:$From",$To)
}
function Gradle([string]$Project, [string[]]$Arguments) {
    $javaPath = & mise where java
    if ($LASTEXITCODE -ne 0) { throw 'mise Java runtime is required.' }
    $env:JAVA_HOME = $javaPath.Trim()
    $env:EXPO_NO_DOTENV = '1'
    if (!$env:NODE_ENV) { $env:NODE_ENV = 'development' }
    if (!$env:ANDROID_HOME) { throw 'Set ANDROID_HOME to the existing Android SDK.' }
    Native (Join-Path $repository 'android/gradlew.bat') (@('-p',$Project,'--max-workers=2','--console=plain','--no-daemon','-Dorg.gradle.jvmargs=-Xmx2g -XX:MaxMetaspaceSize=512m') + $Arguments)
}
switch ($Task) {
    image {
        Native 'docker' @('build','--memory=4g','--cpu-quota=400000','-t','islemind-desktop-link:offline',$root)
        # The persistent container has bounded resources and dedicated regenerable Cargo volumes.
        Native 'docker' @('run','-d','--init','--cpus=4','--memory=4g','--name',$Container,'--mount',"type=bind,source=$root,target=/work",'--mount','type=volume,source=islemind-link-target,target=/target','--mount','type=volume,source=islemind-link-registry,target=/usr/local/cargo/registry','islemind-desktop-link:offline','tail','-f','/dev/null')
    }
    build {
        Linux @('cargo','build','--locked','--workspace','--all-features','--target','x86_64-pc-windows-gnu','--bins','--example','offline_harness_server')
        foreach ($name in @('desktop-link-bridge','desktop-link-adapter','desktop-link-fixture-agent','desktop-link-relay','desktop-link-desktop')) {
            Copy-Artifact "/target/x86_64-pc-windows-gnu/debug/$name.exe" (Join-Path $binaries "$name.exe")
        }
        Copy-Artifact '/target/x86_64-pc-windows-gnu/debug/WebView2Loader.dll' (Join-Path $binaries 'WebView2Loader.dll')
        Copy-Artifact '/target/x86_64-pc-windows-gnu/debug/examples/offline_harness_server.exe' (Join-Path $binaries 'offline_harness_server.exe')
    }
    android {
        Linux @('sh','scripts/build-android.sh')
        foreach ($abi in @(@('aarch64-linux-android','arm64-v8a'),@('x86_64-linux-android','x86_64'))) {
            Copy-Artifact "/target/$($abi[0])/release/libdesktop_link_android.so" (Join-Path $repository "plugins/android-desktop-link/jniLibs/$($abi[1])/libdesktop_link_android.so")
        }
    }
    test {
        # Integration tests intentionally run separately compiled test processes.
        Linux @('cargo','build','--locked','-p','desktop-link-adapter','--features','test-fixtures','--bins')
        Linux @('cargo','test','--locked','--workspace','--all-features')
    }
    windows-test { & "$PSScriptRoot/test-windows.ps1" -Container $Container }
    generate {
        Linux @('cargo','run','--locked','-p','desktop-link-protocol','--bin','generate-types','--','generated/protocol.ts')
        Copy-Item -LiteralPath (Join-Path $root 'generated/protocol.ts') -Destination (Join-Path $repository 'src/modules/desktop-link/generated/protocol.ts')
    }
    check {
        Linux @('cargo','fmt','--all','--','--check')
        Linux @('cargo','clippy','--locked','--workspace','--all-targets','--all-features','--','-D','warnings')
        Linux @('sh','scripts/check-generated.sh')
        $formal = (Get-FileHash -LiteralPath (Join-Path $root 'generated/protocol.ts') -Algorithm SHA256).Hash
        $mobile = (Get-FileHash -LiteralPath (Join-Path $repository 'src/modules/desktop-link/generated/protocol.ts') -Algorithm SHA256).Hash
        if ($formal -ne $mobile) { throw 'Mobile generated types differ from the formal contract.' }
    }
    apk { Gradle (Join-Path $root 'android-offline') @(':app:assembleDebug') }
    native {
        Push-Location $repository
        try { Native 'node' @('services/desktop-link/scripts/apply-native.cjs') } finally { Pop-Location }
        Gradle (Join-Path $repository 'android') @(':app:compileDebugKotlin','-PreactNativeArchitectures=arm64-v8a,x86_64')
    }
    run {
        $RunDirectory = [IO.Path]::GetFullPath($RunDirectory)
        if (!(Test-Path -LiteralPath $RunDirectory)) { Native (Join-Path $binaries 'desktop-link-bridge.exe') @('offline-init','--directory',$RunDirectory,'--binaries',$binaries) }
        $info = [Diagnostics.ProcessStartInfo]::new((Join-Path $binaries 'desktop-link-desktop.exe'))
        $info.UseShellExecute = $false; $info.CreateNoWindow = $true
        foreach ($argument in @('--bridge',(Join-Path $binaries 'desktop-link-bridge.exe'),'--config',(Join-Path $RunDirectory 'bridge.json'),'--data',(Join-Path $RunDirectory 'state'),'--offline-test')) { $info.ArgumentList.Add($argument) }
        if ($OpenSettings) { $info.ArgumentList.Add('--settings') }
        $process = [Diagnostics.Process]::Start($info)
        if ($process.WaitForExit(750)) { throw "Offline tray owner exited during startup ($($process.ExitCode)). Verify the complete Windows artifact directory and WebView2 Runtime." }
        Write-Output "Offline tray owner started: $($process.Id). Use its tray menu to open settings or exit. Real product compatibility: 0/24."
    }
    android-test {
        if (!$Serial) { throw 'Supply an explicit emulator serial; physical devices are excluded.' }
        & "$PSScriptRoot/test-android.ps1" -Adb (Join-Path $env:ANDROID_HOME 'platform-tools/adb.exe') -Serial $Serial -Binaries $binaries
    }
    report {
        [IO.Directory]::CreateDirectory((Join-Path $root 'target')) | Out-Null
        Linux @('cargo','run','--locked','--release','-p','desktop-link-core','--example','offline_performance','--','target/offline-performance.json')
        Write-Output "Performance report: $(Join-Path $root 'target/offline-performance.json')"
    }
}
