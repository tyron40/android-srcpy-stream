param(
    [ValidateSet('qwen2.5vl:3b', 'qwen2.5vl:7b')]
    [string]$Model = 'qwen2.5vl:3b'
)

$ErrorActionPreference = 'Stop'
$settingsDir = Join-Path $env:LOCALAPPDATA 'DeviceControlCenter'
New-Item -ItemType Directory -Force $settingsDir | Out-Null
$statusPath = Join-Path $settingsDir 'local-vision-setup.json'
$mutex = [System.Threading.Mutex]::new($false, 'Local\DeviceControlCenter.OllamaSetup')
$locked = $false
try { $locked = $mutex.WaitOne(0) } catch [System.Threading.AbandonedMutexException] { $locked = $true }
if (-not $locked) { $mutex.Dispose(); exit 0 }

function Set-Status([string]$Phase, [string]$Text) {
    $state = @{ phase = $Phase; model = $Model; message = $Text; pid = $PID }
    $temp = "$statusPath.$PID.tmp"
    $state | ConvertTo-Json -Compress | Set-Content -LiteralPath $temp -Encoding UTF8
    Move-Item -LiteralPath $temp -Destination $statusPath -Force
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
        $state = Invoke-RestMethod -Uri 'http://127.0.0.1:11434/api/tags' -TimeoutSec 3
        if ($null -ne $state.models) { return $state }
    } catch {}
    return $null
}

function Install-Ollama {
    # Windows x64 installer and digest from the Microsoft WinGet manifest for Ollama 0.19.0.
    $url = 'https://github.com/ollama/ollama/releases/download/v0.19.0/OllamaSetup.exe'
    $hash = 'F499E7A9A7261CEA75FFE60DBEB838D20C861CF3AC4CDB9E6BD87658E8D2F401'
    $download = Join-Path $settingsDir 'OllamaSetup-0.19.0.exe'
    try {
        Set-Status 'downloading' 'Downloading the official Ollama installer. This may take several minutes.'
        $curl = Get-Command curl.exe -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($curl) {
            & $curl.Source --fail --location --retry 2 --connect-timeout 25 --max-time 1200 --output $download $url
            if ($LASTEXITCODE -ne 0) { throw 'The Ollama installer download failed. Check your connection and retry.' }
        } else {
            $ProgressPreference = 'SilentlyContinue'
            Invoke-WebRequest -Uri $url -OutFile $download -UseBasicParsing -TimeoutSec 1200
        }
        if ((Get-FileHash -LiteralPath $download -Algorithm SHA256).Hash -ne $hash) {
            throw 'The Ollama installer did not match its published checksum. Retry to download a fresh copy.'
        }
        Set-Status 'installing' 'Installing Ollama for your Windows account.'
        $installer = Start-Process -FilePath $download -ArgumentList @('/VERYSILENT', '/SUPPRESSMSGBOXES', '/NORESTART', '/CURRENTUSER') -PassThru
        if (-not $installer.WaitForExit(600000)) {
            Stop-Process -Id $installer.Id -Force -ErrorAction SilentlyContinue
            throw 'The Ollama installer took too long. Retry after closing any Ollama setup window.'
        }
        if ($installer.ExitCode -ne 0) { throw "The Ollama installer exited with code $($installer.ExitCode)." }
    } finally {
        Remove-Item -LiteralPath $download -Force -ErrorAction SilentlyContinue
    }
}

try {
    Set-Status 'checking' 'Checking local Ollama setup.'
    $env:OLLAMA_HOST = '127.0.0.1:11434'
    $ollama = Find-Ollama
    if (-not $ollama) {
        Install-Ollama
        $ollama = Find-Ollama
        if (-not $ollama) { throw 'Ollama finished installing, but Windows has not made the executable available. Retry setup.' }
    }
    if (-not (Local-ModelList)) {
        Set-Status 'starting' 'Starting Ollama on this PC.'
        Start-Process -FilePath $ollama -ArgumentList 'serve' -WindowStyle Hidden
        for ($i=0; $i -lt 25; $i++) {
            Start-Sleep -Seconds 1
            if (Local-ModelList) { break }
        }
    }
    $state = Local-ModelList
    if (-not $state) { throw 'Ollama did not start on this PC. Retry setup.' }
    if ($state.models.name -notcontains $Model) {
        Set-Status 'pulling' "Downloading $Model. The model is several gigabytes."
        $pull = Start-Process -FilePath $ollama -ArgumentList @('pull', $Model) -WindowStyle Hidden -PassThru -RedirectStandardError (Join-Path $settingsDir 'ollama-pull.log')
        if (-not $pull.WaitForExit(3600000)) {
            Stop-Process -Id $pull.Id -Force -ErrorAction SilentlyContinue
            throw "The model download timed out. Retry to continue downloading $Model."
        }
        if ($pull.ExitCode -ne 0) { throw "Ollama could not download $Model. Check your connection and disk space, then retry." }
        $state = Local-ModelList
        if ($state.models.name -notcontains $Model) { throw "Ollama did not list $Model after download." }
    }
    Set-Status 'ready' "$Model is ready. Phone Agent can use local vision."
    exit 0
} catch {
    Set-Status 'failed' $_.Exception.Message
    exit 1
} finally {
    $mutex.ReleaseMutex()
    $mutex.Dispose()
}
