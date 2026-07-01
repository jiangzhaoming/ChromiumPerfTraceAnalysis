<#
  EtlCommon.ps1 - shared helpers for the generic ETL CPU-analysis drivers.
  Dot-source it:  . "$PSScriptRoot\EtlCommon.ps1"

  These helpers are trace-agnostic: they work on ANY merged ETL (browser,
  onnxruntime, a service, etc.). Nothing here depends on a Chromium HTML trace.
#>

# Locate xperf.exe (WPT). Order: explicit path, WPTInternal, Windows Kits, PATH.
function Resolve-Xperf {
  param([string]$Xperf)
  $candidates = @()
  if ($Xperf) { $candidates += $Xperf }
  $candidates += 'C:\Program Files\WPTInternal\xperf.exe'
  $candidates += 'C:\Program Files (x86)\Windows Kits\10\Windows Performance Toolkit\xperf.exe'
  foreach ($c in $candidates) { if (Test-Path $c) { return (Resolve-Path $c).Path } }
  $cmd = Get-Command xperf.exe -ErrorAction SilentlyContinue
  if ($cmd) { return $cmd.Source }
  throw "xperf.exe not found. Install the Windows Performance Toolkit or pass -Xperf."
}

# Configure symbol decoding env for xperf.
#   -SymbolPath        : local dirs containing .pdb files (e.g. an anaheim-win32-syms dump,
#                        or an onnxruntime build's symbols dir). Multiple allowed.
#   -SymCache          : writable dir for xperf's generated .symcache files (NOT the repo).
#   -NoSymbolServer    : do not append the public Microsoft symbol server.
# Returns the composed _NT_SYMBOL_PATH for logging.
function Set-EtlSymbolEnv {
  param(
    [string[]]$SymbolPath = @(),
    [string]$SymCache = (Join-Path $env:TEMP 'EtlSymCache'),
    [switch]$NoSymbolServer
  )
  New-Item -ItemType Directory -Force -Path $SymCache | Out-Null
  $parts = @()
  foreach ($p in $SymbolPath) {
    if (-not $p) { continue }
    $rp = Resolve-Path $p -ErrorAction SilentlyContinue
    if ($rp) { $parts += $rp.Path } else { $parts += $p }
  }
  if (-not $NoSymbolServer) {
    $downstream = Join-Path $SymCache '_ossyms'
    New-Item -ItemType Directory -Force -Path $downstream | Out-Null
    $parts += "srv*$downstream*https://msdl.microsoft.com/download/symbols"
  }
  $env:_NT_SYMCACHE_PATH = $SymCache
  $env:_NT_SYMBOL_PATH = ($parts -join ';')
  return $env:_NT_SYMBOL_PATH
}

# Parse `xperf -a process -withcmdline` CSV text into objects.
# Columns: Start Time, End Time, Process, DataPtr, "Name ( PID)", ParentPID, SessionID, UniqueKey, Command Line
function ConvertFrom-XperfProcessList {
  param([Parameter(Mandatory, ValueFromPipeline)][string[]]$Lines)
  process {
    foreach ($line in $Lines) {
      if ($line -match '^\s*Start Time' -or [string]::IsNullOrWhiteSpace($line)) { continue }
      $f = $line -split ',', 9
      if ($f.Count -lt 5) { continue }
      $namePid = $f[4].Trim()
      $name = $null; $procId = $null
      if ($namePid -match '^(.*)\(\s*(\d+)\)\s*$') { $name = $matches[1].Trim(); $procId = [int]$matches[2] }
      else { $name = $namePid }
      $startRaw = $f[0].Trim(); $endRaw = $f[1].Trim()
      [pscustomobject]@{
        Name        = $name
        ProcessId   = $procId
        StartUs     = ($startRaw -as [long])   # $null for MIN
        EndUs       = ($endRaw   -as [long])   # $null for MAX
        ParentPid   = ($f[5].Trim() -as [int])
        CommandLine = if ($f.Count -ge 9) { $f[8].Trim() } else { '' }
      }
    }
  }
}
