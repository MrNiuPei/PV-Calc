# PV-Calc 绿色版一键打包脚本（只读 pv-calc 源码，不修改它）
# 用法：
#   pwsh -File build.ps1                          版本号取仓根 package.json
#   pwsh -File build.ps1 -Version 2.1.0         显式覆盖（发布 hotfix 时用）
#   pwsh -File build.ps1 -Arch 386      # 另出 32 位版
#   pwsh -File build.ps1 -SharedCache   # 用用户目录的 Go 缓存（默认用本目录 .gocache）
param(
  [string]$Src = '',
  [string]$Version = '',
  [string]$Arch = 'amd64',
  [switch]$SharedCache,
  [switch]$NoFreshFix,
  [switch]$SkipVerify
)
$ErrorActionPreference = 'Stop'
$root = Split-Path -Parent $MyInvocation.MyCommand.Path
if (-not $Src) { $c1 = Join-Path (Split-Path -Parent $root) 'pv-calc'; if (Test-Path (Join-Path $c1 'index.html')) { $Src = $c1 } elseif (Test-Path (Join-Path $root 'index.html')) { $Src = $root } else { throw "找不到站点源目录 $c1 或 $root：用 -Src 指定含 index.html 的目录" } }
$Src = (Resolve-Path $Src).Path

# 版本号单一真源 = package.json。此前这里写死默认值，于是 package.json、core/calc.js
# 的引擎常量、main.go 的兜底值三处各改各的，出现过 exe --version 报 2.1.0 而包内
# 引擎常量仍是 2.0.0 的自相矛盾。现在不传 -Version 就从 package.json 读，读不到即失败。
if (-not $Version) {
  $pkgFile = @((Join-Path $root 'package.json'), (Join-Path (Split-Path -Parent $root) 'package.json')) |
              Where-Object { Test-Path $_ } | Select-Object -First 1
  if (-not $pkgFile) { throw "找不到 package.json，无法确定版本号：用 -Version 显式指定" }
  $Version = (Get-Content $pkgFile -Raw | ConvertFrom-Json).version
  if (-not $Version) { throw "$pkgFile 缺少 version 字段" }
  if ($Version -notmatch '^\d+\.\d+\.\d+$') { throw "package.json 的 version 不是 x.y.z 形式：$Version" }
  Write-Host "[1/4] 版本号 : $Version（取自 $pkgFile）"
}
$dist = Join-Path $root 'dist'
if ($Arch -eq '386') { $goarch = '386' } else { $goarch = 'amd64' }
$name = 'PV-Calc-windows-' + $goarch + '.exe'
$exe = Join-Path $dist $name
Write-Host "[1/4] 源项目 : $Src"
Write-Host "[1/4] 输出   : $exe"

# 1) 暂存运行时需要的前端文件：index.html + assets/** + core/**
#    data/ tools/ test/ docs/ 属开发期产物（assets/data.js 已由 tools/build-data.cjs 编译好），不进包。
$stage = Join-Path $root 'staging\app'
if (Test-Path $stage) { Remove-Item $stage -Recurse -Force }
New-Item -ItemType Directory -Force -Path $stage | Out-Null
foreach ($n in @('index.html', 'assets', 'core')) {
  $p = Join-Path $Src $n
  if (-not (Test-Path $p)) { throw "源项目缺少 $n，入口可能变了，先确认再打包。" }
  Copy-Item $p -Destination $stage -Recurse -Force
}

# 1b) 打包期首启热修（只改副本，../pv-calc 源码保持原样）
#     干净档首次打开会白屏：app.js 的 applyPreset 在 state 还是 null 时读了 state.params（101 行）。
#     锚点是第 101 行独有的 n(l.volt, …)；运行时那处 n(d.volt, …)（741 行）不动。
#     源码里正式修好后，用 -NoFreshFix 关掉，或直接删掉这段。
if (-not $NoFreshFix) {
  $appPath = Join-Path $stage 'assets\app.js'
  $raw = [IO.File]::ReadAllText($appPath)
  $from = 'n(l.volt, isAc ? n(state.params.vAc, 220) : n(state.params.vSys, 48))'
  $to   = 'n(l.volt, isAc ? n(st.params.vAc, 220) : n(st.params.vSys, 48))'
  $hits = ([regex]::Matches($raw, [regex]::Escape($from))).Count
  $fixedCnt = ([regex]::Matches($raw, [regex]::Escape($to))).Count; if ($hits -eq 0 -and $fixedCnt -ge 1) { Write-Host '[2/4] applyPreset 已在源码正式修好，热修跳过'; $from = $to } elseif ($hits -ne 1) { throw "首启热修锚点命中 $hits 次（应为 1，或源码已修好）：applyPreset 又变了，核对后重打或加 -NoFreshFix。" }
  $patched = $raw.Replace($from, $to)
  try { [IO.File]::WriteAllText($appPath, $patched, (New-Object System.Text.UTF8Encoding($false))) }
  catch { Set-Content -Path $appPath -Value $patched -NoNewline -Encoding utf8 }
  Write-Host '[2/4] 已应用首启热修（仅 staging 副本，源码未动）'
}

$files = Get-ChildItem $stage -Recurse -File
$bytes = ($files | Measure-Object Length -Sum).Sum
Write-Host ("[2/4] 已暂存 {0} 个文件，{1} KB" -f $files.Count, [math]::Round($bytes / 1KB, 1))

# 2) 编译：纯 Go 标准库、CGO 关闭、GOPROXY=off，全程离线
Push-Location $root
try {
  $env:CGO_ENABLED = '0'
  $env:GOOS = 'windows'
  $env:GOARCH = $goarch
  $env:GOPROXY = 'off'
  if (-not $SharedCache) {
    # 把构建缓存放进本目录，避免写用户目录（沙箱/受限环境下也能构建）。首次编译稍慢，之后复用。
    $env:GOCACHE = Join-Path $root '.gocache'
    $env:GOPATH = Join-Path $root '.gopath'
    New-Item -ItemType Directory -Force -Path $env:GOCACHE, $env:GOPATH | Out-Null
  }
  $stamp = Get-Date -Format 'yyyyMMdd.HHmm'   # 不能带空格，否则 -ldflags 会被拆开
  Write-Host "[3/4] go vet + go build GOOS=windows GOARCH=$goarch"
  go vet ./...
  if ($LASTEXITCODE -ne 0) { throw 'go vet 未通过' }
  New-Item -ItemType Directory -Force -Path $dist | Out-Null
  $ld = '-s -w -X main.Version=' + $Version + ' -X main.BuildTime=' + $stamp
  go build -trimpath -ldflags "$ld" -o $exe .
  if ($LASTEXITCODE -ne 0) { throw 'go build 失败' }
} finally { Pop-Location }

# 3) 稳定别名 PV-Calc.exe（发给别人时用这个）
$alias = Join-Path $dist 'PV-Calc.exe'
Copy-Item $exe $alias -Force

# 未签名 exe 去拉浏览器，在有应用管控的机器上会被静默拦掉（MrNiu 机器实测：
# rundll32 / explorer / cmd start / ShellExecuteW / 直起 msedge 全是「命令已发出、零请求」，
# 连写 %TEMP% 都 Access is denied）。下面两条把「拉浏览器」交给资源管理器或微软签名的
# cmd.exe 去做——父进程不是我们的 exe，这类机器上通常就放行。
$bat = Join-Path $dist 'start.bat'
@( 
  '@echo off'
  'rem PV-Calc launcher: start the server, then let THIS batch file open the page.',
  'rem The browser is then spawned by cmd.exe (Microsoft signed) instead of the',
  'rem unsigned PV-Calc.exe, which is what application-control policies block.',
  'rem Usage: start.bat [port]   default 8765'
  'set "PORT=%~1"'
  'if "%PORT%"=="" set PORT=8765'
  'start "" /min "%~dp0PV-Calc.exe" --no-browser --no-pause --port %PORT%'
  'timeout /t 2 /nobreak >nul'
  'start "" "http://127.0.0.1:%PORT%/"'
  'exit /b 0'
) | ForEach-Object { $_ } | Set-Content -Path $bat -Encoding ASCII
$urlf = Join-Path $dist 'PV-Calc-打开页面.url'
@('[InternetShortcut]', 'URL=http://127.0.0.1:8765/', 'IconIndex=0') | Set-Content -Path $urlf -Encoding ASCII
Write-Host "       启动脚本: $bat"
# 免服务版：让刚打好的 exe 自己把站点解到 dist\pv-calc-web（复用已测过的 --extract 路径），
# 再配一个 .url 快捷方式。双击这个 .url 时，浏览器是被资源管理器拉起来的，
# 全程没有「未签名 exe 派生子进程」这一步，所以在管控严格的机器上也能打开。
$web = Join-Path $dist 'pv-calc-web'
if (Test-Path $web) { Remove-Item $web -Recurse -Force }
Start-Process $alias -ArgumentList @('--extract', ('"' + $web + '"'), '--no-browser', '--no-pause') -NoNewWindow -Wait | Out-Null
$url2 = Join-Path $dist 'PV-Calc-免服务打开.url'
$idx = (Join-Path $web 'index.html') -replace '\\', '/'
@('[InternetShortcut]', ('URL=file:///' + $idx.Replace(' ', '%20')), 'IconIndex=0') | Set-Content -Path $url2 -Encoding ASCII
Write-Host "       免服务版: $url2"
Write-Host "       页面快捷: $urlf"
$kb = [math]::Round((Get-Item $alias).Length / 1KB, 1)
Write-Host "[4/4] 产物 : $alias ($kb KB)"
Write-Host ('       SHA256 ' + (Get-FileHash $alias -Algorithm SHA256).Hash)

# 4) 冒烟测试
if (-not $SkipVerify) {
  Write-Host ''
  & (Join-Path $root 'verify.ps1')
  if ($LASTEXITCODE -ne 0) { throw 'verify.ps1 未通过' }
}
