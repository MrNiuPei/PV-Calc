$root = Split-Path -Parent $MyInvocation.MyCommand.Path
$out = Join-Path $root 'dist\pv-calc-web'
$exe = Join-Path $root 'dist\PV-Calc.exe'
if (Test-Path $out) { Remove-Item $out -Recurse -Force }
$o = Join-Path $root '.verify\extract.txt'
New-Item -ItemType Directory -Force -Path (Split-Path $o) | Out-Null
Start-Process $exe -ArgumentList @('--extract', ('"' + $out + '"'), '--no-browser') -NoNewWindow -Wait -RedirectStandardOutput $o -RedirectStandardError ($o + '.err') | Out-Null
Get-Content $o
''
if (Test-Path $out) {
  Get-ChildItem $out -Recurse -File | ForEach-Object { $_.FullName.Replace($out, '') + '  ' + $_.Length }
  ''
  'index.html 存在: ' + (Test-Path (Join-Path $out 'index.html'))
} else { '解包目录未生成' }
