$ErrorActionPreference = 'Continue'
$taskName = 'WiFiPortal-AutoLogin'
$removed = $false

try {
    $task = Get-ScheduledTask -TaskName $taskName -ErrorAction SilentlyContinue
    if ($task) {
        Unregister-ScheduledTask -TaskName $taskName -Confirm:$false -ErrorAction Stop
        Write-Host "已删除计划任务：$taskName"
        $removed = $true
    }
} catch {
    Write-Host "删除计划任务失败：$($_.Exception.Message)"
}

$startup = [Environment]::GetFolderPath('Startup')
$lnkPath = Join-Path $startup 'WiFiPortal-AutoLogin.lnk'
if (Test-Path -LiteralPath $lnkPath) {
    Remove-Item -LiteralPath $lnkPath -Force
    Write-Host "已删除启动文件夹快捷方式：$lnkPath"
    $removed = $true
}

if (-not $removed) { Write-Host '没有发现已安装的 WiFiPortal-AutoLogin 自启项。' }
Write-Host '程序文件和日志仍保留在程序目录，可手动删除。'