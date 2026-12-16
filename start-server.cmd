@echo off
setlocal
rem wb-gateway 启动器
rem 注意：本文件必须保存为 CRLF 行尾 + ANSI(GBK) 编码。
rem 存成 UTF-8 或 LF 会让 cmd 解析错位，表现为双击后窗口一闪而过、服务没起来。
cd /d "%~dp0"

rem ---------- 日志级别 ----------
rem 取值：info、warn、error、silent（大小写不敏感；debug 等价 info，off / none 等价 silent）
rem 默认 warn：不输出 info 类日志（启动横幅、逐请求耗时行），只留 warn / error
rem 本行只提供兜底默认：.env 或外部环境变量里的 WB_LOG_LEVEL 优先生效，不会被它压住
rem 作用范围仅限本窗口的 stdout / stderr；控制台网页的日志面板仍是全量
set "WB_LOG_LEVEL_DEFAULT=info"

rem node 探测顺序：WB_NODE 显式指定 -> WorkBuddy 托管 node -> PATH 里的 node
rem 不写死本机绝对路径，换机器 / 换用户名 / 升级 node 都不用改脚本
set "NODE="
if defined WB_NODE if exist "%WB_NODE%" set "NODE=%WB_NODE%"
if not defined NODE for /d %%d in ("%USERPROFILE%\.workbuddy\binaries\node\versions\*") do if exist "%%~fd\node.exe" set "NODE=%%~fd\node.exe"
if not defined NODE set "NODE=node"

echo [wb-gateway] node: %NODE%
"%NODE%" -v >nul 2>nul
if errorlevel 1 (
  echo.
  echo 找不到可用的 node：安装 Node.js 20.6+ 并加入 PATH，或设置 WB_NODE 指向 node.exe。
  echo Node.js not found. Install Node.js 20.6+ and add it to PATH, or set WB_NODE.
  pause
  exit /b 1
)

echo [wb-gateway] starting gateway...
"%NODE%" --env-file-if-exists=.env scripts\doctor.mjs
if errorlevel 1 (
  echo.
  echo 自检未通过，已中止启动。请先修正上面的 FAIL 项。
  echo Self-check failed, startup aborted. Fix the FAIL items above.
  echo 若提示 bad option，说明 node 版本过低，需要 20.6 以上。
  pause
  exit /b 1
)
echo.
echo [wb-gateway] 日志级别 %WB_LOG_LEVEL_DEFAULT%（默认值；可用 .env 或 WB_LOG_LEVEL 覆盖）
echo [wb-gateway] 控制台 http://127.0.0.1:8787（端口以 .env 的 API_PORT 为准）
"%NODE%" --env-file-if-exists=.env server.mjs
echo.
echo 网关已退出（exit code %errorlevel%）。若是端口被占用，按上面的提示处理；
echo 其他异常可运行 npm run doctor 排查。提醒：本窗口关闭后网关即停止。
pause
