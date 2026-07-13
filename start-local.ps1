$ErrorActionPreference = "Stop"

$SiteRoot = Split-Path -Parent $MyInvocation.MyCommand.Path
$VenvPython = Join-Path $SiteRoot ".venv\Scripts\python.exe"
$Bridge = Join-Path $SiteRoot "integration\moss_voice_bridge.py"
$BridgeRequirements = Join-Path $SiteRoot "integration\requirements-onnx-web.txt"

$Candidates = @()
if ($env:MOSS_TTS_NANO_ROOT) { $Candidates += $env:MOSS_TTS_NANO_ROOT }
$Candidates += (Join-Path (Split-Path $SiteRoot -Parent) "MOSS-TTS-Nano")
$Candidates += (Join-Path (Split-Path $SiteRoot -Parent) "OpenMOSS-TTS-Nano")
$RepoRoot = $Candidates | Where-Object { Test-Path (Join-Path $_ "onnx_tts_runtime.py") } | Select-Object -First 1
if (-not $RepoRoot) {
  throw "Clone https://github.com/OpenMOSS/MOSS-TTS-Nano beside this project, or set MOSS_TTS_NANO_ROOT to that checkout."
}
$RepoRoot = (Resolve-Path $RepoRoot).Path
$env:MOSS_TTS_NANO_ROOT = $RepoRoot

if (-not (Test-Path $VenvPython)) {
  $SystemPython = (Get-Command python -ErrorAction SilentlyContinue).Source
  $PythonPrefix = @()
  if (-not $SystemPython) {
    $SystemPython = (Get-Command py -ErrorAction SilentlyContinue).Source
    $PythonPrefix = @("-3")
  }
  if (-not $SystemPython) { throw "Python 3.10 or newer is required to run the local MOSS engine." }
  Write-Host "Preparing the lightweight local voice engine (first run only)..."
  & $SystemPython @PythonPrefix -m venv (Join-Path $SiteRoot ".venv")
  & $VenvPython -m pip install -r $BridgeRequirements
}

Write-Host "Starting the private MOSS voice engine..."
Start-Process -FilePath $VenvPython -ArgumentList $Bridge -WorkingDirectory $RepoRoot -WindowStyle Hidden

Write-Host "Opening MOSS / Stream..."
Set-Location $SiteRoot
npm run dev
