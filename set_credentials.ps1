param()
$ErrorActionPreference = 'Stop'
Add-Type -AssemblyName System.Security
Add-Type -AssemblyName System.Windows.Forms
Add-Type -AssemblyName System.Drawing
[System.Windows.Forms.Application]::EnableVisualStyles()

$root = $PSScriptRoot

# 尝试从 Edge/Chrome 已保存的登录里读出账号（仅账号），用于预填。
$suggestedUser = ''
try {
    $node = (Get-Command node -ErrorAction SilentlyContinue).Source
    if ($node) {
        $raw = & $node (Join-Path $root 'extract_edge_login.js') 2>$null
        if ($raw) {
            $info = ($raw -join '') | ConvertFrom-Json
            $suggestedUser = [string]$info.username
        }
    }
} catch { }

$form = New-Object System.Windows.Forms.Form
$form.Text = 'WiFi 门户自动登录 - 保存登录凭据'
$form.Size = New-Object System.Drawing.Size(520, 310)
$form.StartPosition = 'CenterScreen'
$form.FormBorderStyle = 'FixedDialog'
$form.MaximizeBox = $false
$form.MinimizeBox = $false
$form.TopMost = $true
$form.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 10)

$lblTitle = New-Object System.Windows.Forms.Label
$lblTitle.Text = '输入认证门户的账号和密码'
$lblTitle.Font = New-Object System.Drawing.Font('Microsoft YaHei UI', 12, [System.Drawing.FontStyle]::Bold)
$lblTitle.Location = New-Object System.Drawing.Point(24, 18)
$lblTitle.Size = New-Object System.Drawing.Size(460, 30)
$form.Controls.Add($lblTitle)

$lblUser = New-Object System.Windows.Forms.Label
$lblUser.Text = '账号（认证门户账号）'
$lblUser.Location = New-Object System.Drawing.Point(24, 62)
$lblUser.Size = New-Object System.Drawing.Size(460, 22)
$form.Controls.Add($lblUser)

$txtUser = New-Object System.Windows.Forms.TextBox
$txtUser.Location = New-Object System.Drawing.Point(24, 88)
$txtUser.Size = New-Object System.Drawing.Size(456, 30)
$txtUser.Text = $suggestedUser
$form.Controls.Add($txtUser)

$lblPass = New-Object System.Windows.Forms.Label
$lblPass.Text = '密码'
$lblPass.Location = New-Object System.Drawing.Point(24, 130)
$lblPass.Size = New-Object System.Drawing.Size(460, 22)
$form.Controls.Add($lblPass)

$txtPass = New-Object System.Windows.Forms.TextBox
$txtPass.Location = New-Object System.Drawing.Point(24, 156)
$txtPass.Size = New-Object System.Drawing.Size(456, 30)
$txtPass.UseSystemPasswordChar = $true
$form.Controls.Add($txtPass)

$chkShow = New-Object System.Windows.Forms.CheckBox
$chkShow.Text = '显示密码'
$chkShow.Location = New-Object System.Drawing.Point(24, 194)
$chkShow.Size = New-Object System.Drawing.Size(110, 24)
$chkShow.Add_CheckedChanged({ $txtPass.UseSystemPasswordChar = -not $chkShow.Checked })
$form.Controls.Add($chkShow)

$lblHint = New-Object System.Windows.Forms.Label
$lblHint.Text = '凭据只保存在本机，由 Windows 当前用户加密（DPAPI）；不会上传，也不会写进日志。'
$lblHint.ForeColor = [System.Drawing.Color]::DimGray
$lblHint.Location = New-Object System.Drawing.Point(24, 224)
$lblHint.Size = New-Object System.Drawing.Size(456, 36)
$form.Controls.Add($lblHint)

$btnOk = New-Object System.Windows.Forms.Button
$btnOk.Text = '保存'
$btnOk.Location = New-Object System.Drawing.Point(292, 262)
$btnOk.Size = New-Object System.Drawing.Size(90, 32)
$btnOk.Add_Click({
    $u = $txtUser.Text.Trim()
    $p = $txtPass.Text
    if (-not $u -or -not $p) {
        [System.Windows.Forms.MessageBox]::Show('账号和密码都不能为空。', '提示', 'OK', 'Warning') | Out-Null
        return
    }
    try {
        $json = [ordered]@{ username = $u; password = $p } | ConvertTo-Json -Compress
        $bytes = [Text.Encoding]::UTF8.GetBytes($json)
        $protected = [System.Security.Cryptography.ProtectedData]::Protect(
            $bytes, $null, [System.Security.Cryptography.DataProtectionScope]::CurrentUser)
        [IO.File]::WriteAllBytes((Join-Path $root 'credentials.dat'), $protected)
        [System.Windows.Forms.MessageBox]::Show('已保存。之后自动登录时会使用这份凭据。', '保存成功', 'OK', 'Information') | Out-Null
        $form.DialogResult = [System.Windows.Forms.DialogResult]::OK
        $form.Close()
    } catch {
        [System.Windows.Forms.MessageBox]::Show("保存失败：$($_.Exception.Message)", '错误', 'OK', 'Error') | Out-Null
    }
})
$form.Controls.Add($btnOk)

$btnCancel = New-Object System.Windows.Forms.Button
$btnCancel.Text = '取消'
$btnCancel.Location = New-Object System.Drawing.Point(390, 262)
$btnCancel.Size = New-Object System.Drawing.Size(90, 32)
$btnCancel.Add_Click({ $form.DialogResult = [System.Windows.Forms.DialogResult]::Cancel; $form.Close() })
$form.Controls.Add($btnCancel)

$form.AcceptButton = $btnOk
$form.CancelButton = $btnCancel
$form.Add_Shown({ $txtPass.Focus() })
$result = $form.ShowDialog()
if ($result -eq [System.Windows.Forms.DialogResult]::OK) { exit 0 } else { exit 1 }