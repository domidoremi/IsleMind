[CmdletBinding()]
param(
    [Parameter(Mandatory)][string]$Adb,
    [Parameter(Mandatory)][ValidatePattern('^emulator-[0-9]+$')][string]$Serial,
    [Parameter(Mandatory)][string]$Config,
    [Parameter(Mandatory)][string]$Python,
    [Parameter(Mandatory)][switch]$ConformanceTest,
    [string]$Binaries = "$PSScriptRoot/../target/offline-current",
    [string]$Apk = "$PSScriptRoot/../android-offline/app/build/outputs/apk/debug/app-debug.apk",
    [string]$Output = "$PSScriptRoot/../target/android-codex-$([Guid]::NewGuid().ToString('N'))",
    [ValidateRange(60, 1800)][int]$ExecutionSeconds = 360,
    [ValidateRange(60, 1800)][int]$ReviewSeconds = 600
)
$ErrorActionPreference = 'Stop'
if (!$ConformanceTest) { throw 'Explicit -ConformanceTest opt in required.' }
$Adb = (Resolve-Path -LiteralPath $Adb).ProviderPath
$Python = (Resolve-Path -LiteralPath $Python).ProviderPath
$Config = (Resolve-Path -LiteralPath $Config).ProviderPath
$Binaries = (Resolve-Path -LiteralPath $Binaries).ProviderPath
$Apk = (Resolve-Path -LiteralPath $Apk).ProviderPath
$Output = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'Use a new conformance output directory.' }
$bridgeConfig = Get-Content -LiteralPath $Config -Raw -Encoding UTF8 | ConvertFrom-Json -Depth 100
if (!$bridgeConfig.conformance_test -or $bridgeConfig.offline_test -or @($bridgeConfig.projects).Count -ne 1 -or @($bridgeConfig.profiles).Count -ne 1) {
    throw 'One isolated project and one explicit real Codex conformance profile required.'
}
$project = (Resolve-Path -LiteralPath $bridgeConfig.projects[0].directory).ProviderPath
$repository = (Resolve-Path -LiteralPath "$PSScriptRoot/../../..").ProviderPath.TrimEnd('\', '/')
$projectPrefix = $project.TrimEnd('\', '/') + [IO.Path]::DirectorySeparatorChar
$repositoryPrefix = $repository + [IO.Path]::DirectorySeparatorChar
if ($projectPrefix.StartsWith($repositoryPrefix, [StringComparison]::OrdinalIgnoreCase) -or $repositoryPrefix.StartsWith($projectPrefix, [StringComparison]::OrdinalIgnoreCase)) {
    throw 'The engineering project must be isolated from the IsleMind repository.'
}
foreach ($name in @('intervals.py', 'test_intervals.py')) {
    if (!(Test-Path -LiteralPath (Join-Path $project $name) -PathType Leaf)) { throw "Missing isolated engineering input: $name" }
}
$bridge = (Resolve-Path -LiteralPath (Join-Path $Binaries 'desktop-link-bridge.exe')).ProviderPath
$harness = (Resolve-Path -LiteralPath (Join-Path $Binaries 'android_codex_harness_server.exe')).ProviderPath
$package = 'com.islemind.desktoplink.offline'
$runId = "codex-$([Guid]::NewGuid().ToString('N'))"
$phoneFiles = "files/$runId"
$processes = [Collections.Generic.List[object]]::new()
$displayed = [Collections.Generic.HashSet[string]]::new()
$forwarded = [Collections.Generic.HashSet[string]]::new()
$verified = [Collections.Generic.HashSet[int]]::new()
$roundSummaries = [Collections.Generic.List[object]]::new()
$status = 'failed'
$failure = $null
$lastResult = $null
$baselineTests = 0
$previousTests = 0
$previousTestSourceHash = ''
$installed = $false

function Write-Json([string]$Path, $Value) {
    [IO.File]::WriteAllText($Path, (ConvertTo-Json -InputObject $Value -Depth 100), [Text.UTF8Encoding]::new($false))
}
function Invoke-Native([string]$Executable, [string[]]$Arguments) {
    $result = & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "Test executable failed ($LASTEXITCODE): $([IO.Path]::GetFileName($Executable))" }
    return $result
}
function Invoke-Adb([string[]]$Arguments) { Invoke-Native $Adb (@('-s', $Serial) + $Arguments) }
function Start-TestProcess([string]$Executable, [string[]]$Arguments, [string]$Name, [string]$WorkingDirectory = '') {
    $info = [Diagnostics.ProcessStartInfo]::new($Executable)
    $info.UseShellExecute = $false
    $info.CreateNoWindow = $true
    $info.RedirectStandardOutput = $true
    $info.RedirectStandardError = $true
    $info.StandardOutputEncoding = [Text.UTF8Encoding]::new($false)
    $info.StandardErrorEncoding = [Text.UTF8Encoding]::new($false)
    if ($WorkingDirectory) { $info.WorkingDirectory = $WorkingDirectory }
    foreach ($argument in $Arguments) { $info.ArgumentList.Add($argument) }
    $process = [Diagnostics.Process]::Start($info)
    $record = [pscustomobject]@{ Process = $process; Out = $process.StandardOutput.ReadToEndAsync(); Err = $process.StandardError.ReadToEndAsync(); Name = $Name }
    $processes.Add($record)
    return $record
}
function Run-Python([string[]]$Arguments, [string]$Name) {
    $record = Start-TestProcess $Python $Arguments $Name $project
    $timedOut = !$record.Process.WaitForExit(60000)
    if ($timedOut) {
        if (!$record.Process.HasExited) { $record.Process.Kill($true) }
        $record.Process.WaitForExit()
    }
    $stdout = $record.Out.GetAwaiter().GetResult()
    $stderr = $record.Err.GetAwaiter().GetResult()
    [IO.File]::WriteAllText((Join-Path $Output "$Name.log"), ($stdout + $stderr), [Text.UTF8Encoding]::new($false))
    if ($timedOut) { throw "Independent Python verification exceeded 60 seconds: $Name; its owned process tree was stopped and its output was saved." }
    return [pscustomobject]@{ ExitCode = $record.Process.ExitCode; Out = $stdout; Err = $stderr; Text = $stdout + $stderr }
}
function Read-AndroidJson([string]$Name, [switch]$AllowMissing) {
    if ($Name -notmatch '^[a-zA-Z0-9_-]+\.json$') { throw 'Unsafe Android evidence filename.' }
    $text = & $Adb -s $Serial shell run-as $package cat "$phoneFiles/$Name" 2>$null
    if ($LASTEXITCODE -ne 0) {
        if ($AllowMissing) { return $null }
        throw "Cannot read Android evidence: $Name"
    }
    return ($text -join "`n") | ConvertFrom-Json -Depth 100
}
function Send-AndroidFile([string]$Local, [string]$Name) {
    if ($Name -notmatch '^[a-zA-Z0-9_-]+\.json$') { throw 'Unsafe Android input filename.' }
    $staged = "/data/local/tmp/islemind-$runId-$Name"
    Invoke-Adb @('push', $Local, $staged) | Out-Null
    Invoke-Adb @('shell', 'run-as', $package, 'cp', $staged, "$phoneFiles/$Name.pending") | Out-Null
    Invoke-Adb @('shell', 'run-as', $package, 'mv', "$phoneFiles/$Name.pending", "$phoneFiles/$Name") | Out-Null
}
function Invoke-Admin($Action) {
    $file = Join-Path $Output 'local-action.json'
    Write-Json $file $Action
    $result = (Invoke-Native $bridge @('ctl', '--data', (Join-Path $Output 'state'), '--action-file', $file)) | ConvertFrom-Json -Depth 100
    if (!$result.ok) { throw 'Local desktop action was not confirmed.' }
    return $result.value
}
function Test-Engineering([int]$Round) {
    $before = @{}
    foreach ($name in @('intervals.py', 'test_intervals.py')) {
        $before[$name] = (Get-FileHash -LiteralPath (Join-Path $project $name) -Algorithm SHA256).Hash
        Copy-Item -LiteralPath (Join-Path $project $name) -Destination (Join-Path $Output "round-$Round-$name")
    }
    $tests = Run-Python @('-m', 'unittest', '-v') "round-$Round-tests"
    $unitCount = 0
    if ($tests.Text -match 'Ran\s+(\d+)\s+tests?') { $unitCount = [int]$Matches[1] }
    $oracleCode = @'
import itertools, json, pathlib, sys
namespace = {}
exec(compile(pathlib.Path('intervals.py').read_bytes(), 'intervals.py', 'exec'), namespace)
cases = 0
mismatches = []
for a, b, c, d in itertools.product(range(-4, 5), repeat=4):
    if sys.argv[1] == '1' and (a >= b or c >= d):
        continue
    cases += 1
    expected = a < b and c < d and max(a, c) < min(b, d)
    if bool(namespace['overlaps']((a, b), (c, d))) != expected:
        mismatches.append([a, b, c, d])
print(json.dumps({'cases': cases, 'mismatchCount': len(mismatches), 'mismatches': mismatches}))
'@
    $oracleRun = Run-Python @('-c', $oracleCode, $Round.ToString()) "round-$Round-oracle"
    if ($oracleRun.ExitCode -ne 0) { throw "Independent round $Round oracle could not run." }
    $oracle = $oracleRun.Out | ConvertFrom-Json -Depth 100
    Write-Json (Join-Path $Output "round-$Round-oracle.json") $oracle
    $unchanged = $true
    foreach ($name in @('intervals.py', 'test_intervals.py')) {
        if ($before[$name] -ne (Get-FileHash -LiteralPath (Join-Path $project $name) -Algorithm SHA256).Hash) { $unchanged = $false }
    }
    $expectedCases = if ($Round -eq 1) { 1296 } else { 6561 }
    $testSourceChanged = $before['test_intervals.py'] -ne $script:previousTestSourceHash
    $passed = $tests.ExitCode -eq 0 -and $unitCount -gt 0 -and $unitCount -ge $script:baselineTests -and $testSourceChanged -and $oracle.cases -eq $expectedCases -and $oracle.mismatchCount -eq 0 -and $unchanged
    $summary = [ordered]@{
        round = $Round; passed = $passed; testExitCode = $tests.ExitCode; unitTests = $unitCount
        previousUnitTests = $script:previousTests; oracleCases = $oracle.cases; oracleMismatches = $oracle.mismatchCount
        sourceStableDuringVerification = $unchanged; testSourceChanged = $testSourceChanged; sourceSha256 = $before
    }
    $path = Join-Path $Output "round-$Round-verification.json"
    Write-Json $path $summary
    Send-AndroidFile $path "round-$Round-verification.json"
    $roundSummaries.Add($summary)
    if (!$passed) { throw "Round $Round failed independent engineering verification; no later task authorized." }
    $script:previousTests = $unitCount
    $script:previousTestSourceHash = $before['test_intervals.py']
    return $summary
}

try {
    if ((Invoke-Adb @('get-state')) -ne 'device') { throw 'The explicit emulator is not ready.' }
    [IO.Directory]::CreateDirectory($Output) | Out-Null
    [IO.Directory]::CreateDirectory((Join-Path $Output 'android')) | Out-Null
    $baseline = Run-Python @('-m', 'unittest', '-v') 'before-tests'
    if ($baseline.ExitCode -eq 0 -or $baseline.Text -notmatch 'FAIL: test_adjacent') {
        throw 'The isolated starting project did not reproduce test_adjacent; use a fresh defective project.'
    }
    if ($baseline.Text -match 'Ran\s+(\d+)\s+tests?') { $baselineTests = [int]$Matches[1] }
    $previousTests = $baselineTests
    $previousTestSourceHash = (Get-FileHash -LiteralPath (Join-Path $project 'test_intervals.py') -Algorithm SHA256).Hash
    foreach ($name in @('intervals.py', 'test_intervals.py')) {
        Copy-Item -LiteralPath (Join-Path $project $name) -Destination (Join-Path $Output "before-$name")
    }
    Invoke-Adb @('install', '-r', $Apk) | Out-Null
    $installed = $true
    $qr = Join-Path $Output 'phone-pairing.json'
    $owner = Start-TestProcess $harness @($Config, (Join-Path $Output 'state'), $qr, '--conformance-test') 'bridge'
    $clock = [Diagnostics.Stopwatch]::StartNew()
    while (!(Test-Path -LiteralPath $qr)) {
        if ($owner.Process.HasExited -or $clock.Elapsed.TotalSeconds -gt 15) { throw 'Real Codex conformance Bridge did not become ready.' }
        Start-Sleep -Milliseconds 100
    }
    $inputValue = Get-Content -LiteralPath $qr -Raw -Encoding UTF8 | ConvertFrom-Json -Depth 10
    $round1 = @"
Fix the half-open interval overlap defect in intervals.py. First reproduce test_adjacent, fix the code, add meaningful boundary regression tests, and run "$Python" -m unittest -v. Work only in this isolated project. Use local shell and apply_patch only. Do not use MCP, network, subagents, credentials, other repositories or persistent approval rules. Preserve sandbox and approval controls. Explain the change after the tests pass.
"@
    $round2 = @"
Continue in this same thread and isolated project. Preserve the half-open adjacency fix. Extend overlaps so any empty or reversed interval (start >= end) never overlaps. Add meaningful regression tests that first expose the missing rule, fix the implementation, and run "$Python" -m unittest -v. Use local shell and apply_patch only. Do not use MCP, network, subagents, credentials, other repositories or persistent approval rules. Preserve sandbox and approval controls. Explain the change after the tests pass.
"@
    $inputPath = Join-Path $Output 'phone-input.json'
    Write-Json $inputPath @{ qr = $inputValue.qr; round1 = $round1; round2 = $round2; executionSeconds = $ExecutionSeconds; reviewSeconds = $ReviewSeconds }
    $stagedInput = "/data/local/tmp/islemind-$runId-input.json"
    Invoke-Adb @('push', $inputPath, $stagedInput) | Out-Null
    Invoke-Adb @('shell', 'run-as', $package, 'mkdir', '-p', 'files') | Out-Null
    Invoke-Adb @('shell', 'run-as', $package, 'cp', $stagedInput, "files/$runId-input.json") | Out-Null
    $runner = Start-TestProcess $Adb @('-s', $Serial, 'shell', 'am', 'instrument', '-w', '-e', 'mode', 'codex-conformance', '-e', 'runId', $runId, "$package/com.islemind.app.OfflineInstrumentation") 'instrumentation'
    Write-Json (Join-Path $Output 'run.json') @{
        runId = $runId; serial = $Serial; package = $package; project = $project; config = $Config
        harnessSha256 = (Get-FileHash -LiteralPath $harness -Algorithm SHA256).Hash
        apkSha256 = (Get-FileHash -LiteralPath $Apk -Algorithm SHA256).Hash
        realProductCompatibility = 0; acceptedL2AndM1 = $false
    }
    Write-Output "Android real Codex conformance running. Review each full approval JSON printed below, then write its -decision.json in $Output with decision 1 (one-time accept) or 2 (deny). No decision is generated automatically."
    $confirmed = $false
    $granted = $false
    $clock.Restart()
    while (!$runner.Process.HasExited) {
        if ($owner.Process.HasExited) { throw 'Conformance Bridge exited during Android execution.' }
        if ($clock.Elapsed.TotalSeconds -gt (2 * ($ExecutionSeconds + $ReviewSeconds) + 300)) { throw 'Android conformance wall deadline exceeded.' }
        $current = Read-AndroidJson 'result.json' -AllowMissing
        if ($null -eq $current) { Start-Sleep -Milliseconds 200; continue }
        if ($current.runId -ne $runId) { throw 'Android result belongs to another run.' }
        $lastResult = $current
        Write-Json (Join-Path $Output 'android/result.json') $current
        foreach ($name in @($current.artifacts)) {
            if ($name -notmatch '^[a-zA-Z0-9_-]+\.json$') { throw 'Unsafe evidence artifact name.' }
            $local = Join-Path (Join-Path $Output 'android') $name
            if (!(Test-Path -LiteralPath $local)) { Write-Json $local (Read-AndroidJson $name) }
        }
        if ($current.stage -eq 'pairing' -and !$confirmed) {
            $desktop = Invoke-Admin @{ type = 'status' }
            $offer = @($desktop.offers | Where-Object sas -eq $current.sas)
            if ($offer.Count -ne 1 -or $current.sas -notmatch '^[0-9]{8}$') { throw 'Pairing SAS must agree on both conformance endpoints.' }
            Invoke-Admin @{ type = 'confirm'; offerId = $offer[0].offerId; sas = $current.sas } | Out-Null
            $confirmed = $true
        }
        if ($current.stage -eq 'awaiting-grants' -and !$granted) {
            $desktop = Invoke-Admin @{ type = 'status' }
            if (@($desktop.devices).Count -ne 1 -or @($desktop.devices[0].grants).Count -ne 0) { throw 'Pairing must have no implicit project grants.' }
            $peer = $desktop.devices[0]
            Invoke-Admin @{ type = 'setGrants'; clientDeviceId = $peer.clientDeviceId; pairingEpoch = $peer.pairingEpoch; grants = @(@{ projectIndex = 0; profileIndex = 0; permissions = @(1, 2, 3, 4) }) } | Out-Null
            $granted = $true
        }
        $waitingApprovals = @()
        if ($current.PSObject.Properties['waitingApprovals']) {
            $waitingApprovals = @($current.waitingApprovals | Where-Object { $_ })
        }
        foreach ($id in $waitingApprovals) {
            if ($id -notmatch '^approval-[a-f0-9]{64}$') { throw 'Unexpected approval ID.' }
            $approvalPath = Join-Path (Join-Path $Output 'android') "$id.json"
            if (!(Test-Path -LiteralPath $approvalPath)) { Write-Json $approvalPath (Read-AndroidJson "$id.json") }
            if ($displayed.Add($id)) {
                $approvalText = Get-Content -LiteralPath $approvalPath -Raw -Encoding UTF8
                Write-Output $approvalText
                Write-Output "Review the complete approval above. Decision file: $(Join-Path $Output "$id-decision.json")"
            }
            $decisionPath = Join-Path $Output "$id-decision.json"
            if ((Test-Path -LiteralPath $decisionPath) -and !$forwarded.Contains($id)) {
                $decision = Get-Content -LiteralPath $decisionPath -Raw -Encoding UTF8 | ConvertFrom-Json -Depth 10
                if ($decision.decision -isnot [long] -and $decision.decision -isnot [int]) { throw 'Approval decision must be integer 1 or 2.' }
                if ($decision.decision -notin @(1, 2)) { throw 'Only one-time approval decisions are allowed.' }
                Send-AndroidFile $decisionPath "$id-decision.json"
                $forwarded.Add($id) | Out-Null
            }
        }
        if ($current.stage -match '^round-([12])-awaiting-verification$') {
            $round = [int]$Matches[1]
            if (!$verified.Contains($round)) {
                Test-Engineering $round | ConvertTo-Json -Depth 10
                $verified.Add($round) | Out-Null
            }
        }
        if ($current.stage -eq 'failed') {
            $detail = if ($current.PSObject.Properties['detail']) { $current.detail } else { 'No detail reported.' }
            throw "Android conformance failed at $($current.action): $detail"
        }
        Start-Sleep -Milliseconds 200
    }
    $lastResult = Read-AndroidJson 'result.json'
    Write-Json (Join-Path $Output 'android/result.json') $lastResult
    foreach ($name in @($lastResult.artifacts)) {
        $local = Join-Path (Join-Path $Output 'android') $name
        if (!(Test-Path -LiteralPath $local)) { Write-Json $local (Read-AndroidJson $name) }
    }
    if ($lastResult.runId -ne $runId -or $lastResult.stage -ne 'complete' -or !$lastResult.engineeringTaskVerified -or $verified.Count -ne 2 -or $forwarded.Count -lt 1 -or $lastResult.reconnects -lt 1) {
        throw 'Android native real-runtime scope did not meet all engineering, approval and reconnect checks.'
    }
    $status = 'scoped-android-native-chain-verified-full-compatibility-pending'
    Write-Output "Android JNI/Core → Noise → Windows Bridge → Adapter → real Codex: two engineering rounds, reviewed one-time approvals and same-ID reconnect queries verified. Compatibility remains 0/24. Evidence: $Output"
}
catch {
    $failure = $_.Exception.Message
    throw
}
finally {
    if ($installed) {
        & $Adb -s $Serial shell am force-stop $package 2>$null | Out-Null
        if ($LASTEXITCODE -ne 0) { Write-Warning 'Could not stop the task-specific emulator test package.' }
    }
    foreach ($record in $processes) {
        if (!$record.Process.HasExited) { $record.Process.Kill($true) }
        $record.Process.WaitForExit()
        [IO.File]::WriteAllText((Join-Path $Output "$($record.Name)-stdout.log"), $record.Out.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
        [IO.File]::WriteAllText((Join-Path $Output "$($record.Name)-stderr.log"), $record.Err.GetAwaiter().GetResult(), [Text.UTF8Encoding]::new($false))
        $record.Process.Dispose()
    }
    if (Test-Path -LiteralPath $Output -PathType Container) {
        Write-Json (Join-Path $Output 'result.json') @{
            status = $status; failure = $failure; runId = $runId; serial = $Serial; rounds = @($roundSummaries.ToArray())
            android = $lastResult; engineeringTaskVerified = ($status -eq 'scoped-android-native-chain-verified-full-compatibility-pending')
            acceptedL2AndM1 = $false; realProductCompatibility = 0; productionReady = $false
        }
    }
}
