[CmdletBinding()]
param(
    [string]$Container = 'islemind-desktop-link-repro',
    [string]$Output = "$PSScriptRoot/../target/windows-$([Guid]::NewGuid().ToString('N'))"
)
$ErrorActionPreference = 'Stop'
$Output = [IO.Path]::GetFullPath($Output)
if (Test-Path -LiteralPath $Output) { throw 'Use a new Windows test output directory.' }
$debug = Join-Path $Output 'debug'
$examples = Join-Path $debug 'examples'
[IO.Directory]::CreateDirectory($examples) | Out-Null
function Native([string]$Executable, [string[]]$Arguments) {
    & $Executable @Arguments
    if ($LASTEXITCODE -ne 0) { throw "$Executable failed ($LASTEXITCODE)." }
}
$dockerArguments = @('exec','-e','CARGO_TARGET_X86_64_PC_WINDOWS_GNU_LINKER=x86_64-w64-mingw32-gcc','-e','CC_x86_64_pc_windows_gnu=x86_64-w64-mingw32-gcc',$Container)
$buildLog = Join-Path $Output 'build.jsonl'
& docker @dockerArguments cargo test --locked --workspace --all-features --target x86_64-pc-windows-gnu --no-run --message-format=json > $buildLog
if ($LASTEXITCODE -ne 0) { throw 'Windows test compilation failed.' }
Native 'docker' ($dockerArguments + @('cargo','build','--locked','-p','desktop-link-adapter','--features','test-fixtures','--bins','--example','native_gap_acceptance','--target','x86_64-pc-windows-gnu'))
foreach ($name in @('desktop-link-adapter','desktop-link-fixture-agent','desktop-link-recovery-worker')) {
    Native 'docker' @('cp',"${Container}:/target/x86_64-pc-windows-gnu/debug/$name.exe",(Join-Path $debug "$name.exe"))
}
Native 'docker' @('cp',"${Container}:/target/x86_64-pc-windows-gnu/debug/examples/native_gap_acceptance.exe",(Join-Path $examples 'native_gap_acceptance.exe'))
$artifacts = @(Get-Content -LiteralPath $buildLog | ForEach-Object { $_ | ConvertFrom-Json } | Where-Object { $_.reason -eq 'compiler-artifact' -and $_.profile.test -and $_.executable })
if ($artifacts.Count -lt 8) { throw 'Expected Windows unit and integration test artifacts.' }
$saved = @{}
foreach ($key in @('CARGO_TARGET_DIR','DESKTOP_LINK_RECOVERY_WORKER','DESKTOP_LINK_FIXTURE')) { $saved[$key] = [Environment]::GetEnvironmentVariable($key) }
$results = [Collections.Generic.List[object]]::new()
try {
    $env:CARGO_TARGET_DIR = $Output
    $env:DESKTOP_LINK_RECOVERY_WORKER = Join-Path $debug 'desktop-link-recovery-worker.exe'
    $env:DESKTOP_LINK_FIXTURE = Join-Path $debug 'desktop-link-fixture-agent.exe'
    foreach ($artifact in $artifacts) {
        $fileName = [IO.Path]::GetFileName($artifact.executable)
        $local = Join-Path $Output $fileName
        Native 'docker' @('cp',"${Container}:$($artifact.executable)",$local)
        $text = @(& $local --test-threads 2 2>&1)
        $testExit = $LASTEXITCODE
        $log = Join-Path $Output "$fileName.log"
        [IO.File]::WriteAllLines($log, [string[]]$text, [Text.UTF8Encoding]::new($false))
        if ($testExit -ne 0) { Get-Content -LiteralPath $log; throw "Windows test failed: $fileName" }
        $summaries = @($text | Select-String 'test result: ok\. [0-9]+ passed;')
        if ($summaries.Count -ne 1) { throw "Missing test harness result: $fileName" }
        $summary = $summaries[0].ToString()
        $results.Add([ordered]@{ name=$artifact.target.name; artifact=$fileName; passed=$true; summary=$summary })
        Write-Output "$($artifact.target.name): $summary"
    }
    $report = [ordered]@{ schema='islemind.desktop-link.windows-tests.v1'; platform='Windows x64'; compilerTarget='x86_64-pc-windows-gnu'; realProductCompatibility=0; artifacts=@($results) }
    [IO.File]::WriteAllText((Join-Path $Output 'result.json'), (ConvertTo-Json -InputObject $report -Depth 8), [Text.UTF8Encoding]::new($false))
}
finally { foreach ($key in $saved.Keys) { [Environment]::SetEnvironmentVariable($key, $saved[$key]) } }
Write-Output "Windows native test evidence: $Output"
