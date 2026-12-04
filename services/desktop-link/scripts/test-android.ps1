[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Adb,
    [Parameter(Mandatory)][ValidatePattern('^emulator-[0-9]+$')][string]$Serial,
    [string]$Binaries = "$PSScriptRoot/../target/offline-current",
    [string]$Apk = "$PSScriptRoot/../android-offline/app/build/outputs/apk/debug/app-debug.apk",
    [string]$Output = "$PSScriptRoot/../target/android-$([Guid]::NewGuid().ToString('N'))"
)
$ErrorActionPreference = 'Stop'
$Adb = (Resolve-Path -LiteralPath $Adb).Path
$Binaries = (Resolve-Path -LiteralPath $Binaries).Path
$Apk = (Resolve-Path -LiteralPath $Apk).Path
$Output = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'Use a new test output directory.' }
$package = 'com.islemind.desktoplink.offline'
$runId = "offline-$([Guid]::NewGuid().ToString('N'))"
$bridge = Join-Path $Binaries 'desktop-link-bridge.exe'
$relay = Join-Path $Binaries 'desktop-link-relay.exe'
$processes = [Collections.Generic.List[object]]::new()
function Invoke-Native([string]$Executable, [string[]]$Arguments) {
    $result = & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Test executable failed ($LASTEXITCODE): $([IO.Path]::GetFileName($Executable))" }
    return $result
}
function Invoke-Adb([string[]]$Arguments) { Invoke-Native $Adb (@('-s', $Serial) + $Arguments) }
function Start-TestProcess([string]$Executable, [string[]]$Arguments, [string]$Name) {
    $info = [Diagnostics.ProcessStartInfo]::new($Executable)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::Start($info)
    $record = [pscustomobject]@{ Process = $process; Out = $process.StandardOutput.ReadToEndAsync(); Err = $process.StandardError.ReadToEndAsync(); Name = $Name }
    $processes.Add($record)
    return $process
}
function Write-Json([string]$Path, $Value) {
    $text = ConvertTo-Json -InputObject $Value -Depth 16
    [IO.File]::WriteAllText($Path, $text, [Text.UTF8Encoding]::new($false))
}
function Invoke-Admin($Action) {
    $file = Join-Path $Output 'local-action.json'
    Write-Json $file $Action
    $response = (Invoke-Native $bridge @('ctl', '--data', (Join-Path $Output 'state'), '--action-file', $file)) | ConvertFrom-Json
    if (!$response.ok) { throw 'Local desktop action was not confirmed.' }
    return $response.value
}
function Read-Result {
    $text = Invoke-Adb @('shell', 'run-as', $package, 'cat', 'files/result.json')
    return $text | ConvertFrom-Json
}
try {
    Invoke-Adb @('install', '-r', $Apk) | Out-Null
    Invoke-Native $bridge @('offline-init', '--directory', $Output, '--binaries', $Binaries) | Out-Null
    $qr = Join-Path $Output 'phone-input.json'
    $owner = Start-TestProcess (Join-Path $Binaries 'offline_harness_server.exe') @((Join-Path $Output 'bridge.json'), (Join-Path $Output 'state'), $qr) 'bridge'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $qr)) {
        if ($owner.HasExited -or $clock.Elapsed.TotalSeconds -gt 10) { throw 'Offline Bridge did not become ready.' }
        Start-Sleep -Milliseconds 100
    }
    Invoke-Adb @('push', $qr, '/data/local/tmp/islemind-offline-input.json') | Out-Null
    Invoke-Adb @('shell', 'run-as', $package, 'cp', '/data/local/tmp/islemind-offline-input.json', 'files/input.json') | Out-Null
    $runner = Start-TestProcess $Adb @('-s', $Serial, 'shell', 'am', 'instrument', '-w', '-e', 'mode', 'chain', '-e', 'runId', $runId, "$package/com.islemind.app.OfflineInstrumentation") 'instrumentation'
    $confirmed = $false; $granted = $false; $routed = $false
    $clock.Restart()
    while (!$runner.HasExited) {
        if ($clock.Elapsed.TotalSeconds -gt 150) { throw 'Android chain deadline exceeded.' }
        $result = Read-Result
        if (!$result.PSObject.Properties['runId'] -or $result.runId -ne $runId) { Start-Sleep -Milliseconds 100; continue }
        if ($result.stage -eq 'pairing' -and !$confirmed) {
            $status = Invoke-Admin @{ type = 'status' }
            $offer = @($status.offers | Where-Object sas -eq $result.sas)
            if ($offer.Count -ne 1 -or $result.sas -notmatch '^[0-9]{8}$') { throw 'Pairing SAS must agree on both test endpoints.' }
            Invoke-Admin @{ type = 'confirm'; offerId = $offer[0].offerId; sas = $result.sas } | Out-Null
            $confirmed = $true
        }
        if ($result.stage -eq 'awaiting-grants' -and !$granted) {
            $status = Invoke-Admin @{ type = 'status' }
            if (@($status.devices).Count -ne 1 -or @($status.devices[0].grants).Count -ne 0) { throw 'Pairing must have no implicit project grants.' }
            $peer = $status.devices[0]
            Invoke-Admin @{ type = 'setGrants'; clientDeviceId = $peer.clientDeviceId; pairingEpoch = $peer.pairingEpoch; grants = @(@{ projectIndex = 0; profileIndex = 0; permissions = @(1..7) }) } | Out-Null
            $granted = $true
        }
        if ($result.stage -eq 'awaiting-relay' -and !$routed) {
            $status = Invoke-Admin @{ type = 'status' }
            $peer = $status.devices[0]
            $issued = Join-Path $Output 'test-issuer'
            Invoke-Native $relay @('issue-test-tickets', '--output', $issued, '--phone', $peer.clientDeviceId, '--bridge', $status.deviceId, '--epoch', $peer.pairingEpoch) | Out-Null
            $relayProcess = Start-TestProcess $relay @('serve', '--test-verifier', (Join-Path $issued 'verifier.public')) 'relay'
            $tickets = Get-Content -LiteralPath (Join-Path $issued 'tickets.json') -Raw | ConvertFrom-Json
            Start-Sleep -Milliseconds 250
            if ($relayProcess.HasExited) { throw 'Local Relay failed at startup.' }
            $bridgeRoute = Join-Path $Output 'state/relay-route.json'
            Write-Json "$bridgeRoute.pending" @{ endpoint = 'ws://127.0.0.1:41821'; ticket = $tickets.bridge }
            Move-Item -LiteralPath "$bridgeRoute.pending" -Destination $bridgeRoute
            $phoneRoute = Join-Path $Output 'phone-relay.json'
            Write-Json $phoneRoute @{ endpoint = 'ws://10.0.2.2:41821'; ticket = $tickets.phone }
            Invoke-Adb @('push', $phoneRoute, '/data/local/tmp/islemind-offline-relay.json') | Out-Null
            Invoke-Adb @('shell', 'run-as', $package, 'cp', '/data/local/tmp/islemind-offline-relay.json', 'files/relay.json') | Out-Null
            $tickets = $null
            $routed = $true
        }
        Start-Sleep -Milliseconds 100
    }
    $result = Read-Result
    Write-Json (Join-Path $Output 'android-chain-result.json') $result
    if ($result.runId -ne $runId -or $result.stage -ne 'complete' -or !$routed) { throw "Android chain failed: $(ConvertTo-Json -InputObject $result -Compress -Depth 6)" }
    foreach ($mode in @('reopen', 'missing-key')) {
        Invoke-Adb @('shell', 'am', 'instrument', '-w', '-e', 'mode', $mode, '-e', 'runId', $runId, "$package/com.islemind.app.OfflineInstrumentation") | Out-Null
        $check = Read-Result
        Write-Json (Join-Path $Output "android-$mode-result.json") $check
        if ($check.stage -ne 'complete' -or $check.runId -ne $runId) { throw "Android $mode failed." }
    }
    Write-Output "Android → Windows Bridge → independent fixture, direct → local Relay, reopen and missing-key checks passed. Evidence: $Output"
}
finally {
    foreach ($record in $processes) {
        if (!$record.Process.HasExited) { $record.Process.Kill($true) }
        $record.Process.WaitForExit()
        [IO.File]::WriteAllText((Join-Path $Output "$($record.Name).log"), $record.Out.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText((Join-Path $Output "$($record.Name)-error.log"), $record.Err.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
        $record.Process.Dispose()
    }
}
