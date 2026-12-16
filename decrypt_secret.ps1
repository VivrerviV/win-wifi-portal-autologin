$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security

$path = Join-Path $PSScriptRoot 'credentials.dat'
if (-not (Test-Path -LiteralPath $path)) { throw 'credentials.dat 不存在。' }
$bytes = [IO.File]::ReadAllBytes($path)
$plain = [System.Security.Cryptography.ProtectedData]::Unprotect(
    $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
# 用 Base64 输出，避免 Windows PowerShell 5.1 管道编码把非 ASCII 字符弄乱。
$b64 = [Convert]::ToBase64String($plain)
$stdout = [Console]::OpenStandardOutput()
$outBytes = [Text.Encoding]::ASCII.GetBytes($b64)
$stdout.Write($outBytes, 0, $outBytes.Length)
$stdout.Flush()