param(
    [string]$TaskName = 'CampusWiFiGuard-Monitor',
    [int]$DelaySec = 30,
    [string]$PythonExe = ''
)
$ErrorActionPreference = 'Stop'
$root = Split-Path $PSScriptRoot -Parent
$script = Join-Path $root 'monitor_daemon.py'
$worker = Join-Path $root 'auth_worker.js'
$configFile = Join-Path $root 'config.json'
$exampleFile = Join-Path $root 'config.example.json'
$pidFile = Join-Path $root 'monitor.pid'
$user = "$env:USERDOMAIN\$env:USERNAME"

if (-not (Test-Path -LiteralPath $configFile)) {
    throw "未找到 config.json。请先把 config.example.json 复制为 config.json，并填写 network.ssid 与 portal 配置。"
}
if (-not (Test-Path -LiteralPath $script)) { throw "找不到监控脚本：$script" }
if (-not (Test-Path -LiteralPath $worker)) { throw "找不到认证模块：$worker" }

function Find-Python {
    if ($PythonExe) {
        if (-not (Test-Path -LiteralPath $PythonExe)) { throw "指定的 Python 不存在：$PythonExe" }
        if ((Split-Path $PythonExe -Leaf) -ieq 'pythonw.exe') { return $PythonExe }
        $pw = Join-Path (Split-Path $PythonExe -Parent) 'pythonw.exe'
        if (Test-Path -LiteralPath $pw) { return $pw }
        return $PythonExe
    }
    $candidates = @()
    $cmd = Get-Command pythonw.exe -ErrorAction SilentlyContinue
    if ($cmd) { $candidates += $cmd.Source }
    $candidates += @(
        'C:\Program Files\Python313\pythonw.exe',
        'C:\Program Files\Python312\pythonw.exe',
        'C:\Program Files\Python311\pythonw.exe',
        'C:\Program Files\Python310\pythonw.exe',
        'C:\Program Files\Python39\pythonw.exe'
    )
    foreach ($c in $candidates) {
        if ($c -and (Test-Path -LiteralPath $c)) { return $c }
    }
    return $null
}

$pythonw = Find-Python
if (-not $pythonw) {
    throw '找不到 pythonw.exe。请先安装 Python 3.9 或更高版本，并勾选 Add Python to PATH。'
}
$pythonExe = Join-Path (Split-Path $pythonw -Parent) 'python.exe'
if (Test-Path -LiteralPath $pythonExe) {
    $pyVersion = (& $pythonExe --version 2>&1 | Out-String).Trim()
} else {
    $pyVersion = 'pythonw'
}

$nodeCmd = Get-Command node.exe -ErrorAction SilentlyContinue
$nodeExe = if ($nodeCmd) { $nodeCmd.Source } elseif (Test-Path -LiteralPath 'C:\Program Files\nodejs\node.exe') { 'C:\Program Files\nodejs\node.exe' } else { $null }
if (-not $nodeExe) {
    Write-Host '警告：未找到 Node.js。监控仍可运行，但需要自动认证时会失败；请安装 Node.js 22 或更高版本。'
} else {
    $nodeVersion = (& $nodeExe --version 2>&1 | Out-String).Trim()
    $major = 0
    if ($nodeVersion -match '^v?(\d+)\.') { $major = [int]$Matches[1] }
    if ($major -gt 0 -and $major -lt 22) {
        Write-Host "警告：当前 Node.js 为 $nodeVersion，建议升级到 22 或更高版本（需要内置 WebSocket）。"
    }
}

# Stop the previous task/process before registering the updated one.
try {
    $existing = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($existing -and $existing.State -eq 'Running') {
        Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
        Start-Sleep -Milliseconds 600
    }
} catch {}
if (Test-Path -LiteralPath $pidFile) {
    $oldPid = 0
    try { $oldPid = [int](Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) } catch {}
    if ($oldPid -gt 0) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid" -ErrorAction SilentlyContinue
        if ($proc -and $proc.CommandLine -match 'monitor_daemon\.py') {
            Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 500
        }
    }
}

Import-Module ScheduledTasks -ErrorAction Stop
$action = New-ScheduledTaskAction -Execute $pythonw -Argument "`"$script`"" -WorkingDirectory $root
$trigger = New-ScheduledTaskTrigger -AtLogOn -User $user
$trigger.Delay = "PT${DelaySec}S"
$settings = New-ScheduledTaskSettingsSet -AllowStartIfOnBatteries -DontStopIfGoingOnBatteries -StartWhenAvailable `
    -ExecutionTimeLimit ([TimeSpan]::Zero) -MultipleInstances IgnoreNew `
    -RestartCount 999 -RestartInterval (New-TimeSpan -Minutes 1)
$principal = New-ScheduledTaskPrincipal -UserId $user -LogonType Interactive -RunLevel Limited
Register-ScheduledTask -TaskName $TaskName -Action $action -Trigger $trigger -Settings $settings -Principal $principal `
    -Description 'Campus WiFi Guard: lightweight Wi-Fi monitor with automatic captive-portal login.' -Force | Out-Null
Write-Host "已安装计划任务：$TaskName（用户 $user，登录后延迟 $DelaySec 秒，pythonw 隐藏运行）"

Start-ScheduledTask -TaskName $TaskName
Start-Sleep -Seconds 3
$monPid = 0
try { $monPid = [int](Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) } catch {}
$alive = $false
if ($monPid -gt 0) { $alive = [bool](Get-Process -Id $monPid -ErrorAction SilentlyContinue) }
Write-Host "任务状态：$((Get-ScheduledTask -TaskName $TaskName).State)；监控进程：$(if ($alive) { "运行中（PID $monPid）" } else { '未启动，请检查 logs\monitor.log' })"
Write-Host "Python: $pythonw ($pyVersion)"
if ($nodeExe) { Write-Host "Node.js: $nodeExe ($nodeVersion)" }
Write-Host '安装完成。可双击 cmd\status.cmd 查看运行状态。'