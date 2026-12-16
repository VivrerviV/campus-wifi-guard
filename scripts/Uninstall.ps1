param([string]$TaskName = 'CampusWiFiGuard-Monitor')
$ErrorActionPreference = 'Continue'
$root = Split-Path $PSScriptRoot -Parent
$removed = $false

try {
    $task = Get-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
    if ($task) {
        if ($task.State -eq 'Running') {
            Stop-ScheduledTask -TaskName $TaskName -ErrorAction SilentlyContinue
            Start-Sleep -Milliseconds 700
        }
        Unregister-ScheduledTask -TaskName $TaskName -Confirm:$false -ErrorAction Stop
        Write-Host "已删除计划任务：$TaskName"
        $removed = $true
    }
} catch {
    Write-Host "删除计划任务失败：$($_.Exception.Message)"
}

$pidFile = Join-Path $root 'monitor.pid'
if (Test-Path -LiteralPath $pidFile) {
    $oldPid = 0
    try { $oldPid = [int](Get-Content -LiteralPath $pidFile -ErrorAction SilentlyContinue | Select-Object -First 1) } catch {}
    if ($oldPid -gt 0) {
        $proc = Get-CimInstance Win32_Process -Filter "ProcessId=$oldPid" -ErrorAction SilentlyContinue
        if ($proc -and $proc.CommandLine -match 'monitor_daemon\.py') {
            Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
            Write-Host "已停止监控进程：PID $oldPid"
            $removed = $true
        }
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}

if (-not $removed) { Write-Host "没有发现已安装的 $TaskName 后台监控。" }
Write-Host '程序文件、配置、日志和凭据均保留。'