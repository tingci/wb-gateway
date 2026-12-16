<#
  wb-gateway 服务控制：启动 / 停止 / 重启 / 状态 / 日志 / 打开控制台
  直接管理 node 进程（PID 文件 + 隐藏窗口），不依赖 Windows 计划任务。

  生命周期说明：
    由本脚本启动的 node 是当前会话（终端 / WorkBuddy / cmd 窗口）的子进程，
    宿主退出时会一起被回收。想让它活得更久，就双击 gateway.cmd 在独立窗口里启动——
    那个窗口关掉才停。

  PID 文件：data/gateway.pid
#>

[CmdletBinding()]
param(
    [Parameter(Position = 0)]
    [ValidateSet('menu', 'start', 'stop', 'restart', 'status', 'logs', 'open', 'help')]
    [string]$Action = 'menu',

    [Parameter(Position = 1)]
    [int]$Tail = 30
)

$ErrorActionPreference = 'Continue'

$Root    = Split-Path -Parent $PSScriptRoot
$PidFile = Join-Path $Root 'data\gateway.pid'

function Get-Port {
    $envFile = Join-Path $Root '.env'
    if (Test-Path -LiteralPath $envFile) {
        foreach ($line in (Get-Content -LiteralPath $envFile -Encoding UTF8 -ErrorAction SilentlyContinue)) {
            if ($line -match '^\s*API_PORT\s*=\s*(\d{1,5})') { return [int]$Matches[1] }
        }
    }
    return 8787
}

$Port    = Get-Port
$BaseUrl = "http://127.0.0.1:$Port"

# node 探测顺序与 start-server.cmd 一致：WB_NODE -> WorkBuddy 托管 -> 系统安装 -> PATH
function Get-NodeExe {
    if ($env:WB_NODE -and (Test-Path -LiteralPath $env:WB_NODE)) { return $env:WB_NODE }

    $verDir = Join-Path $env:USERPROFILE '.workbuddy\binaries\node\versions'
    if (Test-Path -LiteralPath $verDir) {
        $cand = Get-ChildItem -LiteralPath $verDir -Directory -ErrorAction SilentlyContinue |
                Where-Object { Test-Path -LiteralPath (Join-Path $_.FullName 'node.exe') } |
                Sort-Object Name -Descending | Select-Object -First 1
        if ($cand) { return (Join-Path $cand.FullName 'node.exe') }
    }

    $sys = 'C:\Program Files\nodejs\node.exe'
    if (Test-Path -LiteralPath $sys) { return $sys }

    $cmd = Get-Command node -ErrorAction SilentlyContinue
    if ($cmd) { return $cmd.Source }
    return $null
}

function Get-GatewayPid {
    try {
        $c = Get-NetTCPConnection -LocalPort $Port -State Listen -ErrorAction Stop | Select-Object -First 1
        if ($c) { return [int]$c.OwningProcess }
    } catch {}
    return 0
}

function Read-PidFile {
    if (Test-Path -LiteralPath $PidFile) {
        $v = Get-Content -LiteralPath $PidFile -ErrorAction SilentlyContinue | Select-Object -First 1
        if ($v -match '^\d+$') { return [int]$v }
    }
    return 0
}

# 用 .NET WebRequest 而不是 Invoke-WebRequest：后者走系统代理，
# 本机存在 http_proxy 时会把 127.0.0.1 也代理出去，健康检查必然失败。
function Get-Health {
    try {
        $req = [System.Net.WebRequest]::Create("$BaseUrl/healthz")
        $req.Proxy = $null
        $req.Timeout = 4000
        $resp = $req.GetResponse()
        $reader = New-Object System.IO.StreamReader($resp.GetResponseStream())
        $body = $reader.ReadToEnd()
        $reader.Close()
        $resp.Close()
        return ($body | ConvertFrom-Json)
    } catch { return $null }
}

function Get-LogFile {
    return (Join-Path $Root ("logs\gateway-" + (Get-Date -Format 'yyyy-MM-dd') + ".log"))
}

function Invoke-Start {
    $running = Get-GatewayPid
    if ($running -gt 0) {
        $h = Get-Health
        if ($h) {
            Write-Host "  . 已在运行（PID $running, v$($h.version)），无需启动。" -ForegroundColor Yellow
        } else {
            Write-Host "  . 端口 $Port 已被 PID $running 占用，但接口无响应。" -ForegroundColor Yellow
        }
        return 0
    }

    $node = Get-NodeExe
    if (-not $node) {
        Write-Host "  x 找不到 node.exe" -ForegroundColor Red
        Write-Host "    装 Node.js 20.6+，或设 WB_NODE=<node.exe 绝对路径>。" -ForegroundColor DarkGray
        return 1
    }

    try {
        $proc = Start-Process -FilePath $node `
                    -ArgumentList '--env-file-if-exists=.env', 'server.mjs' `
                    -WorkingDirectory $Root `
                    -WindowStyle Hidden `
                    -PassThru -ErrorAction Stop
    } catch {
        Write-Host "  x 启动失败：$($_.Exception.Message)" -ForegroundColor Red
        return 1
    }

    try { Set-Content -LiteralPath $PidFile -Value $proc.Id -Encoding ASCII -ErrorAction SilentlyContinue } catch {}

    for ($i = 0; $i -lt 24; $i++) {
        Start-Sleep -Milliseconds 500
        if ($proc.HasExited) { break }
        $p = Get-GatewayPid
        if ($p -gt 0) {
            $h = Get-Health
            if ($h) {
                Write-Host "  ok 已启动  PID $p  v$($h.version)  $BaseUrl" -ForegroundColor Green
                return 0
            }
        }
    }

    Write-Host "  x 启动超时：端口 $Port 在 12 秒内未就绪" -ForegroundColor Red
    Write-Host "    日志：$(Get-LogFile)" -ForegroundColor DarkGray
    return 1
}

function Invoke-Stop {
    $targets = @()

    $fromFile = Read-PidFile
    if ($fromFile -gt 0 -and (Get-Process -Id $fromFile -ErrorAction SilentlyContinue)) {
        $targets += $fromFile
    }

    # 端口占用者兜底：覆盖「手动 node 启动」「PID 文件丢失」「上次异常退出」三种情况
    $onPort = Get-GatewayPid
    if ($onPort -gt 0 -and ($targets -notcontains $onPort)) { $targets += $onPort }

    if ($targets.Count -eq 0) {
        Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue
        Write-Host "  . 服务未在运行。" -ForegroundColor Yellow
        return 0
    }

    foreach ($p in $targets) {
        try {
            Stop-Process -Id $p -Force -ErrorAction Stop
            Write-Host "  ok 已结束 PID $p" -ForegroundColor Green
        } catch {
            Write-Host "  x 无法结束 PID $p：$($_.Exception.Message)" -ForegroundColor Red
        }
    }

    Remove-Item -LiteralPath $PidFile -Force -ErrorAction SilentlyContinue

    for ($i = 0; $i -lt 20; $i++) {
        Start-Sleep -Milliseconds 300
        if ((Get-GatewayPid) -eq 0) { return 0 }
    }
    Write-Host "  ! 端口 $Port 仍被占用，请手动检查 Get-NetTCPConnection -LocalPort $Port" -ForegroundColor Yellow
    return 1
}

function Invoke-Restart {
    Write-Host "  正在停止..." -ForegroundColor DarkGray
    $rc = Invoke-Stop
    if ($rc -ne 0) { return $rc }
    Start-Sleep -Milliseconds 600
    Write-Host "  正在启动..." -ForegroundColor DarkGray
    return (Invoke-Start)
}

function Invoke-Status {
    $running = Get-GatewayPid
    $h       = Get-Health
    $logFile = Get-LogFile

    Write-Host ""
    Write-Host "  wb-gateway    $BaseUrl" -ForegroundColor Cyan
    Write-Host "  --------------------------------------------------" -ForegroundColor DarkGray

    if ($running -gt 0) {
        $parent = ''
        try {
            $ci = Get-CimInstance Win32_Process -Filter "ProcessId=$running" -ErrorAction Stop
            $pp = Get-CimInstance Win32_Process -Filter "ProcessId=$($ci.ParentProcessId)" -ErrorAction SilentlyContinue
            if ($pp) { $parent = "  (父 " + $pp.Name + ")" }
        } catch {}
        Write-Host "  进程          PID $running$parent"
    } else {
        Write-Host "  进程          未运行" -ForegroundColor Yellow
    }

    if ($h) {
        Write-Host "  接口          OK  v$($h.version)  uptime $($h.uptimeSec)s  provider=$($h.provider)" -ForegroundColor Green
    } else {
        Write-Host "  接口          无响应" -ForegroundColor Yellow
    }

    if (Test-Path -LiteralPath $logFile) {
        $count = (Get-Content -LiteralPath $logFile -Encoding UTF8 -ErrorAction SilentlyContinue | Measure-Object).Count
        $kb    = [Math]::Round((Get-Item -LiteralPath $logFile).Length / 1KB, 1)
        Write-Host "  今日日志      $count 行 / $kb KB" -ForegroundColor DarkGray
    } else {
        Write-Host "  今日日志      尚无" -ForegroundColor DarkGray
    }

    Write-Host "  生存期        随宿主会话结束（关掉终端 / WorkBuddy 即停）" -ForegroundColor DarkGray
    Write-Host ""
    return 0
}

function Invoke-Logs {
    $logFile = Get-LogFile
    if (-not (Test-Path -LiteralPath $logFile)) {
        Write-Host "  今日还没有日志：$logFile" -ForegroundColor Yellow
        return 0
    }
    Write-Host "  $(Split-Path -Leaf $logFile)  最后 $Tail 行" -ForegroundColor Cyan
    Write-Host "  --------------------------------------------------" -ForegroundColor DarkGray
    # 必须走 Write-Host：调用方是 `exit (Invoke-Logs)`，管道输出会被当作退出码吞掉。
    # -Encoding UTF8 不能省：日志是 UTF-8，5.1 的 Get-Content 默认按 ANSI(GBK) 读会乱码。
    Get-Content -LiteralPath $logFile -Tail $Tail -Encoding UTF8 | ForEach-Object { Write-Host "  $_" }
    Write-Host ""
    return 0
}

function Invoke-Open {
    Start-Process $BaseUrl
    Write-Host "  已在浏览器打开 $BaseUrl" -ForegroundColor Green
    return 0
}

function Show-Help {
    Write-Host ""
    Write-Host "  用法：gateway.cmd [命令]" -ForegroundColor Cyan
    Write-Host ""
    Write-Host "    start      启动服务（已在运行则跳过）" -ForegroundColor Gray
    Write-Host "    stop       停止服务" -ForegroundColor Gray
    Write-Host "    restart    重启服务" -ForegroundColor Gray
    Write-Host "    status     查看进程 / 接口 / 日志概况（默认）" -ForegroundColor Gray
    Write-Host "    logs [n]   显示今日日志最后 n 行（默认 30）" -ForegroundColor Gray
    Write-Host "    open       打开控制台页面" -ForegroundColor Gray
    Write-Host ""
    Write-Host "  不带参数双击：进入交互菜单" -ForegroundColor DarkGray
    Write-Host "  服务随宿主会话结束；想要更久，双击本脚本在独立窗口里启动。" -ForegroundColor DarkGray
    Write-Host ""
    return 0
}

function Invoke-Menu {
    while ($true) {
        Clear-Host
        $running = Get-GatewayPid

        Write-Host ""
        Write-Host "  wb-gateway 服务控制" -ForegroundColor Cyan
        Write-Host "  --------------------------------------------------" -ForegroundColor DarkGray

        if ($running -gt 0) {
            $h = Get-Health
            if ($h) {
                Write-Host "  当前：运行中  PID $running  v$($h.version)" -ForegroundColor Green
            } else {
                Write-Host "  当前：进程在，接口无响应  PID $running" -ForegroundColor Yellow
            }
        } else {
            Write-Host "  当前：未运行" -ForegroundColor Yellow
        }

        Write-Host ""
        Write-Host "   [1] 启动        [2] 停止        [3] 重启"
        Write-Host "   [4] 状态        [5] 日志        [6] 打开控制台"
        Write-Host "   [0] 退出"
        Write-Host ""
        $choice = Read-Host "  请选择"

        switch ($choice) {
            '1' { Invoke-Start   | Out-Null; Read-Host "  按回车返回" }
            '2' { Invoke-Stop    | Out-Null; Read-Host "  按回车返回" }
            '3' { Invoke-Restart | Out-Null; Read-Host "  按回车返回" }
            '4' { Invoke-Status  | Out-Null; Read-Host "  按回车返回" }
            '5' { Invoke-Logs    | Out-Null; Read-Host "  按回车返回" }
            '6' { Invoke-Open    | Out-Null; Start-Sleep -Seconds 1 }
            '0' { return 0 }
            default { }
        }
    }
}

switch ($Action) {
    'start'   { exit (Invoke-Start) }
    'stop'    { exit (Invoke-Stop) }
    'restart' { exit (Invoke-Restart) }
    'status'  { exit (Invoke-Status) }
    'logs'    { exit (Invoke-Logs) }
    'open'    { exit (Invoke-Open) }
    'help'    { exit (Show-Help) }
    default   { exit (Invoke-Menu) }
}
