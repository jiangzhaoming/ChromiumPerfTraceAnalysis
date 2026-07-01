<#
.SYNOPSIS
  CPU-usage summary from an ETL: samples bucketed by process/module/function
  (-detail), or CPU utilization over time (-Util) to locate hot intervals.
  Trace-agnostic (browser, onnxruntime, ...).
.DESCRIPTION
  Wraps `xperf -a profile`. Use -Util first (no symbols needed) to find a hot time
  window, then -Detail (symbolized) for a function-level breakdown, or switch to
  Invoke-EtlCpuStack.ps1 for full call stacks.
.EXAMPLE
  # CPU-over-time to find hot regions (1s buckets):
  .\Invoke-EtlCpuProfile.ps1 -Etl run.etl -Util 1
.EXAMPLE
  # Symbolized CPU-by-function over a window:
  .\Invoke-EtlCpuProfile.ps1 -Etl run.etl -Detail -StartUs 1000000 -EndUs 3000000 -SymbolPath C:\ort\syms
#>
param(
  [Parameter(Mandatory)][string]$Etl,
  [string]$Out,
  [switch]$Detail,
  [double]$Util,
  [double]$StartUs,
  [double]$EndUs,
  [string[]]$SymbolPath = @(),
  [string]$SymCache = (Join-Path $env:TEMP 'EtlSymCache'),
  [switch]$NoSymbolServer,
  [string]$Xperf
)
. "$PSScriptRoot\EtlCommon.ps1"
if (-not (Test-Path $Etl)) { throw "ETL not found: $Etl" }
$xperf = Resolve-Xperf $Xperf
$base = [IO.Path]::GetFileNameWithoutExtension($Etl)
if (-not $Out) { $Out = Join-Path (Get-Location) "$base.profile.txt" }

$xargs = @('-i', $Etl)
# -detail needs symbols for function names; -util does not.
if ($Detail) {
  $symPath = Set-EtlSymbolEnv -SymbolPath $SymbolPath -SymCache $SymCache -NoSymbolServer:$NoSymbolServer
  Write-Host "[symbols] _NT_SYMBOL_PATH=$symPath"
  $xargs += @('-o', $Out, '-symbols', '-a', 'profile', '-detail')
} else {
  $xargs += @('-o', $Out, '-a', 'profile')
  if ($PSBoundParameters.ContainsKey('Util')) { $xargs += @('-util', "$([int]$Util)") }
}
if ($PSBoundParameters.ContainsKey('StartUs')) {
  $lo = [long][math]::Floor($StartUs)
  $hi = if ($PSBoundParameters.ContainsKey('EndUs')) { [long][math]::Ceiling($EndUs) } else { $lo + 1 }
  $xargs += @('-range', "$lo", "$hi")
}
Write-Host "[xperf] $xperf $($xargs -join ' ')"
$sw = [Diagnostics.Stopwatch]::StartNew()
& $xperf @xargs
$code = $LASTEXITCODE
Write-Host "[xperf] exit=$code elapsedSec=$([math]::Round($sw.Elapsed.TotalSeconds,1))"
if ($code -ne 0) { throw "xperf failed ($code)" }
Write-Host "[out] $Out ($((Get-Item $Out).Length) bytes)"
Get-Item $Out
