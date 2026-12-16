$ErrorActionPreference = 'Continue'
$taskName = 'WiFiPortal-Monitor'
$root = $PSScriptRoot
$script = Join-Path $root 'monitor_daemon.py'
$monitorJs = Join-Path $root 'monitor.js'
$removed = $false

try {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        if ($task.State -eq 'Running') { Stop-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue; Start-Sleep -Milliseconds 700 }
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
        Write-Host "已删除计划任务：$taskName"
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
        if ($proc -and ($proc.CommandLine -like "*$script*" -or $proc.CommandLine -like "*$monitorJs*")) {
            Stop-Process -Id $oldPid -Force -ErrorAction SilentlyContinue
            Write-Host "已停止监控进程：PID $oldPid"
            $removed = $true
        }
    }
    Remove-Item -LiteralPath $pidFile -Force -ErrorAction SilentlyContinue
}
$statePath = Join-Path $root 'monitor_state.json'
if (Test-Path -LiteralPath $statePath) {
    try {
        $st = Get-Content -LiteralPath $statePath -Raw | ConvertFrom-Json
        $st.status = 'stopped'; $st.statusText = '已卸载'; $st.lastCheckAt = (Get-Date).ToString('o')
        $st | ConvertTo-Json -Depth 4 | Set-Content -LiteralPath $statePath -Encoding UTF8
    } catch {}
}

if (-not $removed) { Write-Host '没有发现已安装的 WiFiPortal-Monitor 后台监控。' }
Write-Host '程序文件、日志和开机自动登录任务均保留。'