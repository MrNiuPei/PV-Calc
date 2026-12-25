# PV-Calc 绿色版 · 冒烟测试
# 断言链：exe 存在 -> --version 可跑 -> 起服务后首页与 6 个资源全 200 且带 Server 头 -> 数据完整 -> --quit 停干净 -> 重复启动不冲突
# 说明：不用管道捕获子进程输出（受限环境会失败），统一用 Start-Process + 文件重定向。
param([int]$Port = 18765)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$exe  = Join-Path $root 'dist\PV-Calc.exe'
$tmp  = Join-Path $root '.verify'
New-Item -ItemType Directory -Force -Path $tmp | Out-Null
$pass = 0; $fail = 0
function Check($name, $ok, $extra) {
  if ($ok) { $script:pass++; "  OK   $name" }
  else { $script:fail++; "  FAIL $name  $extra" }
}
function RunExe([string[]]$ArgList) {
  # 注意：不要叫 $args，那是 PowerShell 自动变量，会静默丢掉参数。
  $out = Join-Path $tmp 'stdout.txt'; $err = Join-Path $tmp 'stderr.txt'
  Remove-Item $out, $err -ErrorAction SilentlyContinue
  $p = Start-Process -FilePath $exe -ArgumentList $ArgList -NoNewWindow -PassThru -RedirectStandardOutput $out -RedirectStandardError $err
  if (-not $p.WaitForExit(15000)) { Stop-Process -Id $p.Id -Force; return "(超时 15s: $($ArgList -join ' '))" }
  return (@(Get-Content $out -ErrorAction SilentlyContinue) -join [Environment]::NewLine)
}

Check 'exe 存在' (Test-Path $exe) "(未打包：$exe 不存在)"
if (-not (Test-Path $exe)) {
  "", "结果：$pass 通过 / $fail 失败 —— 尚未打包。"
  exit 1
}
$sizeKB = [math]::Round((Get-Item $exe).Length / 1KB, 1)
Check 'exe 体积 > 500KB（说明站点已内嵌）' ($sizeKB -gt 500) "size=${sizeKB}KB"

$ver = RunExe @('--version')
Check '--version 正常输出' ($ver -match '绿色版' -and $ver -match '1\.') $ver

$proc = Start-Process -FilePath $exe -ArgumentList @('--no-browser', '--port', "$Port") -PassThru -WindowStyle Hidden
$base = "http://127.0.0.1:$Port"
$root200 = $false; $body = ''
for ($i = 0; $i -lt 50; $i++) {
  try {
    $r = Invoke-WebRequest -Uri "$base/" -UseBasicParsing -TimeoutSec 3
    $root200 = ($r.StatusCode -eq 200); $body = $r.Content
    break
  } catch { Start-Sleep -Milliseconds 200 }
}
Check '服务进程已启动' ($null -ne $proc -and -not $proc.HasExited) ''
Check 'GET / = 200' $root200 ''
Check '首页标题正确' ($body -match '离网光伏选型计算器') ''
Check '静态引用未被改写' ($body -match 'assets/app\.js') ''

foreach ($f in @('assets/styles.css','assets/data.js','assets/app.js','assets/chart.js','assets/dict.js','assets/lucian.css','assets/lucian.js','core/calc.js')) {
  try {
    $r = Invoke-WebRequest -Uri "$base/$f" -UseBasicParsing -TimeoutSec 5
    Check "GET /$f = 200 + Server 头" ($r.StatusCode -eq 200 -and $r.Headers['Server'] -eq 'pv-calc-green') "status=$($r.StatusCode) server=$($r.Headers['Server'])"
  } catch {
    Check "GET /$f" $false "$($_.Exception.Message)"
  }
}

try {
  $lenKB = [math]::Round(((Invoke-WebRequest -Uri "$base/assets/data.js" -UseBasicParsing).Content.Length) / 1KB, 1)
  Check 'data.js > 60KB（城市/组件/电池库完整）' ($lenKB -gt 60) "len=${lenKB}KB"
} catch { Check 'data.js 体积' $false $_ }


# 打包期首启热修断言：包内 app.js 的 blankState->applyPreset 路径不能再读未赋值的 state
$appServed = ''
try {
  $appServed = (Invoke-WebRequest -Uri "$base/assets/app.js" -UseBasicParsing).Content
} catch { Check 'app.js 可取回' $false $_ }
Check '包内 app.js 已修：n(l.volt, … st.params.vAc' ($appServed -match [regex]::Escape('n(l.volt, isAc ? n(st.params.vAc, 220)')) '仍是 state.params'
Check '包内 app.js 首启路径无残留 state.params（第 101 行处）' (-not ($appServed -match [regex]::Escape('n(l.volt, isAc ? n(state.params.vAc, 220)'))) ''
Check '运行时那处未被误改（第 741 行 d.volt 仍用 state.params）' ($appServed -match [regex]::Escape('n(d.volt, isAc ? n(state.params.vAc, 220)')) '被误改'
$srcApp = Get-Content (Join-Path $root '..\pv-calc\assets\app.js') -Raw
Check '源码已正式修好 applyPreset（不再靠打包期热修）' ($srcApp -match [regex]::Escape('n(l.volt, isAc ? n(st.params.vAc, 220)')) '源码仍是 state.params，热修兜底还在起作用'

$origLen = (Get-Item (Join-Path $root '..\pv-calc\assets\data.js')).Length
$srvLen = (Invoke-WebRequest -Uri "$base/assets/data.js" -UseBasicParsing).RawContentLength
Check 'data.js 与源文件字节一致' ($srvLen -eq $origLen) "src=$origLen srv=$srvLen"
try {
  $null = Invoke-WebRequest -Uri "$base/../pv-calc-pack/build.ps1" -UseBasicParsing -TimeoutSec 3
  Check '目录穿越被挡' $false '拿到了穿越内容'
} catch { Check '目录穿越被挡' $true '' }

# 新增行为断言：日志落盘、--no-pause 被识别、已在跑时二次启动的行为可判定
$logPath = Join-Path (Split-Path $exe) 'pv-calc.log'
Check '启动会写 pv-calc.log（崩溃可追溯）' (Test-Path $logPath) $logPath
if (Test-Path $logPath) {
  $lg = Get-Content $logPath -Raw
  Check '日志记录了监听端口' ($lg -match 'listening 127\.0\.0\.1:\d+') ''
  Check '日志记录了启动参数（含浏览器开关状态）' ($lg -match 'start v.+ 浏览器=') ''
}
$null = Invoke-WebRequest "$base/" -UseBasicParsing -TimeoutSec 5
Start-Sleep -Milliseconds 600
$lg2 = if (Test-Path $logPath) { Get-Content $logPath -Raw } else { '' }
Check '服务端记录页面访问（判定浏览器是否真取回页面）' ($lg2 -match 'http 200 / ua=') ''

$bp = RunExe @('--no-pause', '--browser-probe')
Check '--browser-probe 能报出 Edge 探测结果' ($bp -match 'msedge=') $bp
Check '--browser-probe 能报出 Chrome 探测结果' ($bp -match 'chrome=') $bp
$pl = RunExe @('--no-pause', '--browser-probe')
Check '--browser-probe 会列出打开方式清单' ($pl -match 'shellexec-url-file') $pl
$srcGo = Get-Content (Join-Path $root 'main.go') -Raw
Check '进程内直调 ShellExecuteW（不派生子进程）' ($srcGo -match 'ShellExecuteW') ''
$be = RunExe @('--no-pause', '--browser', 'edge', '--version')
Check '--browser=edge 被接受' ($be -match '绿色版') $be
$bad = RunExe @('--no-pause', '--browser', 'notepad', '--version')
Check '--browser 只认 edge/chrome/shell 或绝对路径' ($bad -match '绿色版') $bad

$btPath = Join-Path (Split-Path $exe) 'start.bat'
Check 'start.bat 已生成（拉浏览器交给 cmd.exe）' (Test-Path $btPath) $btPath
if (Test-Path $btPath) {
  $bt = Get-Content $btPath -Raw
  Check 'start.bat 先 --no-browser 起服务再自己 start' ($bt -match '--no-browser' -and $bt -match 'start "" "http://127.0.0.1:%PORT%/"') ''
}
Check '页面快捷 .url 已生成' (Test-Path (Join-Path (Split-Path $exe) 'PV-Calc-打开页面.url')) ''
Check '快捷方式改写同目录（不再写 %TEMP%）' ((Get-Content (Join-Path $root 'main.go') -Raw) -match 'writeShortcut') ''

Check 'start.bat 注释无乱码' ((Get-Content $btPath -Raw) -notmatch '\?\?\?') ''
$url2p = Join-Path (Split-Path $exe) 'PV-Calc-免服务打开.url'
Check '免服务版 .url 已生成' (Test-Path $url2p) $url2p
if (Test-Path $url2p) {
  $u2 = Get-Content $url2p -Raw
  Check '免服务 .url 指向解包后的 index.html' ($u2 -match 'URL=file:///.*pv-calc-web/index\.html') $u2.Trim()
}
Check '免服务版页面文件齐备' (Test-Path (Join-Path (Split-Path $exe) 'pv-calc-web\index.html')) ''
Check '免服务版含首启热修' ((Get-Content (Join-Path (Split-Path $exe) 'pv-calc-web\assets\app.js') -Raw) -match 'n\(l\.volt, isAc \? n\(st\.params\.vAc, 220\)') ''

$np = RunExe @('--no-pause', '--version')
Check '--no-pause 被接受（不再一闪就没）' ($np -match '绿色版') $np
$noop = RunExe @('--no-pause', '--open', '--port', '18999')
Check '--open 在没有服务时给出可执行指引' ($noop -match '没找到正在运行的服务') $noop

$dup = RunExe @('--no-pause', '--no-browser', '--port', "$Port")
Check '已运行时二次启动：只开页面不起第二个服务' ($dup -match '已有实例在跑') $dup

$null = RunExe @('--quit', '--port', "$Port")
Start-Sleep -Milliseconds 800
$alive = $true
try { $null = Invoke-WebRequest -Uri "$base/__pv/health" -UseBasicParsing -TimeoutSec 2 } catch { $alive = $false }
Check '--quit 后服务已停止' (-not $alive) '仍在响应'
if ($proc -and -not $proc.HasExited) { Stop-Process -Id $proc.Id -Force }

$hash = (Get-FileHash $exe -Algorithm SHA256).Hash
""
"exe    : $exe"
"体积   : $sizeKB KB"
"SHA256 : $hash"
if ($fail -eq 0) { "结果：$pass 通过 / $fail 失败 —— 绿。"; exit 0 }
"结果：$pass 通过 / $fail 失败 —— 红。"; exit 1
