param(
    [ValidateSet('qwen2.5vl:3b', 'qwen2.5vl:7b')]
    [string]$Model = 'qwen2.5vl:3b'
)

$ErrorActionPreference = 'Stop'
$settingsDir = Join-Path $env:LOCALAPPDATA 'DeviceControlCenter'
New-Item -ItemType Directory -Force $settingsDir | Out-Null
$statusPath = Join-Path $settingsDir 'local-vision-status.txt'

function Set-Status([string]$Text) {
    Set-Content -LiteralPath $statusPath -Value $Text -Encoding UTF8
    Write-Host $Text
}

function Find-Ollama {
    $command = Get-Command ollama.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
    if ($command) { return $command.Source }
    $program = Join-Path $env:LOCALAPPDATA 'Programs\Ollama\ollama.exe'
    if (Test-Path -LiteralPath $program -PathType Leaf) { return $program }
    return $null
}

function Local-ModelList {
    try {
        return Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 3
    } catch { return $null }
}

try {
    Set-Status 'Checking local Ollama setup...'
    $env:OLLAMA_HOST = '127.0.0.1:11434'
    $ollama = Find-Ollama
    if (-not $ollama) {
        $winget = Get-Command winget.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if (-not $winget) { throw 'Windows App Installer is needed. Install Ollama from https://ollama.com/download/windows, then run this setup again.' }
        Set-Status 'Installing Ollama with WinGet...'
        & $winget.Source install --id Ollama.Ollama --exact --source winget --scope user --silent --accept-package-agreements --accept-source-agreements
        $ollama = Find-Ollama
        if (-not $ollama) { throw 'Ollama installation did not finish. Open Ollama or install it from https://ollama.com/download/windows, then retry.' }
    }
    if (-not (Local-ModelList)) {
        Set-Status 'Starting Ollama on this PC...'
        Start-Process -FilePath $ollama -ArgumentList 'serve' -WindowStyle Hidden
        for ($i=0; $i -lt 20; $i++) {
            Start-Sleep -Seconds 1
            if (Local-ModelList) { break }
        }
    }
    $state = Local-ModelList
    if (-not $state) { throw 'Ollama did not start on 127.0.0.1:11434. Open Ollama from the Start menu and retry.' }
    if ($state.models.name -notcontains $Model) {
        Set-Status "Downloading $Model. This model is a multi-gigabyte download."
        & $ollama pull $Model
        if ($LASTEXITCODE -ne 0) { throw "Ollama could not download $Model. Check the internet connection and disk space, then retry." }
        $state = Local-ModelList
        if ($state.models.name -notcontains $Model) { throw "Ollama did not list $Model after download." }
    }
    Set-Status "Ready: $Model is installed. Phone Agent can use local vision."
    exit 0
} catch {
    Set-Status $_.Exception.Message
    exit 1
}
