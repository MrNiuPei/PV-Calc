#!/usr/bin/env node
/* =====================================================================
   PV-Calc 统一入口（零依赖）

   一条命令覆盖四件事：自检 → 起本地服务 → 跑测试 → 打绿色版 exe。
   布局自适应：既能在 git 仓（根 = 站点跳转页 + pv-calc/ 子目录）里跑，
   也能在平铺布局（根 = 项目本体 + Go 打包壳）里跑，无需改命令。

   用法：
     node start.cjs                自检 + 起服务 + 打开浏览器（开发默认）
     node start.cjs check          只自检：运行时文件齐全、data.js 是否落后于 data/*.json、引用是否断链
     node start.cjs serve [端口]   只起服务，默认 8765，响应头 no-store（根治 file:// 的 Ctrl+F5 问题）
     node start.cjs test           聚合跑全部测试套件，失败非零退出
     node start.cjs build          用 tools/build-data.cjs 重编译 assets/data.js
     node start.cjs pack [-Version 2.1.0]  调仓内 packer/ 打 exe，随后自动跑 verify.ps1 冒烟
     node start.cjs stamp          打印源码指纹（git 短 sha + 运行时文件哈希），用于核对 exe 内嵌的是哪一版

   依赖：
     开发期：仅 Node ≥ 18（无需 npm install，本仓 0 依赖）
     打包期：另需 Go 1.27；打包壳随仓维护，见 packer/（外部壳可用 PVCALC_SHELL 覆盖）
     重跑 Excel 对表：另需 Python + openpyxl（tools/dump-excel.py）
   ===================================================================== */
'use strict';
const fs = require('fs'), path = require('path'), http = require('http'), crypto = require('crypto'), cp = require('child_process');

const HERE = __dirname;
/* 自适应定位项目根：仓库布局用 pv-calc/ 子目录，平铺布局用当前目录 */
function locate() {
  const nested = path.join(HERE, 'pv-calc');
  if (fs.existsSync(path.join(nested, 'index.html'))) return nested;
  if (fs.existsSync(path.join(HERE, 'index.html'))) return HERE;
  throw new Error('找不到 index.html：--help 看用法');
}
const PRJ = locate();
/* 绿色版运行时文件清单；build.ps1 按目录整体暂存 index.html + assets/ + core/，
   这里逐文件列出只为自检用（缺任一即报错），新增运行时文件必须同步登记 */
const RUNTIME = ['index.html', 'assets/app.js', 'assets/chart.js', 'assets/data.js', 'assets/data.json', 'assets/dict.js', 'assets/styles.css', 'assets/lucian.css', 'assets/lucian.js', 'core/calc.js', 'core/netq.js'];
const MIME = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.ico': 'image/x-icon', '.txt': 'text/plain; charset=utf-8' };
const ok = (m) => console.log('  ✓ ' + m);
const bad = (m) => console.log('  ✗ ' + m);
const info = (m) => console.log('  · ' + m);
function sha256(p) { return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex').slice(0, 12); }
/* 不用子进程取 git 信息（受限环境里管道会被禁），直接读 .git 解析 HEAD */
function gitStamp() {
  try {
    let dir = PRJ, g;
    for (;;) { g = path.join(dir, '.git'); if (fs.existsSync(g)) break; const up = path.dirname(dir); if (up === dir) return '(不在 git 仓内)'; dir = up; }
    if (fs.statSync(g).isFile()) { const m = fs.readFileSync(g, 'utf8').match(/gitdir:\s*(.+)/); if (m) g = path.resolve(dir, m[1].trim()); }
    const head = fs.readFileSync(path.join(g, 'HEAD'), 'utf8').trim();
    const ref = head.match(/^ref:\s*(.+)$/);
    if (!ref) return head.slice(0, 7) + ' (detached)';
    const rp = path.join(g, ref[1]);
    if (fs.existsSync(rp)) return fs.readFileSync(rp, 'utf8').trim().slice(0, 7);
    const packed = fs.readFileSync(path.join(g, 'packed-refs'), 'utf8').split('\n');
    const hit = packed.find(l => l.trim().endsWith(' ' + ref[1]));
    return hit ? hit.trim().split(/\s+/)[0].slice(0, 7) : head.slice(0, 7);
  } catch (err) { return '(读不到 git 信息)'; }
}

function cmdCheck(quiet) {
  let fail = 0;
  if (!quiet) console.log('项目根 ' + PRJ);
  const missing = RUNTIME.filter(r => !fs.existsSync(path.join(PRJ, r)));
  missing.length ? (fail++, bad('运行时文件缺失: ' + missing.join(', '))) : ok('运行时文件 ' + RUNTIME.length + ' 个齐全');
  const html = fs.readFileSync(path.join(PRJ, 'index.html'), 'utf8');
  const refs = [...html.matchAll(/(?:src|href)="([^"]+\.js|[^"]+\.css)"/g)].map(m => m[1]).filter(u => !/^https?:|^data:/.test(u));
  const broken = refs.filter(u => !fs.existsSync(path.join(PRJ, u.split('?')[0])));
  broken.length ? (fail++, bad('断链引用: ' + broken.join(', '))) : ok('index.html 引用的 ' + refs.length + ' 个本地资源都在位');
  if (/cdn|unpkg|jsdelivr|googleapis/i.test(html)) { fail++; bad('index.html 出现外链/CDN'); } else ok('无 CDN、无外链字体（可离线）');
  const dj = path.join(PRJ, 'assets', 'data.js');
  if (fs.existsSync(dj) && fs.existsSync(path.join(PRJ, 'data'))) {
    const newest = Math.max(...fs.readdirSync(path.join(PRJ, 'data')).filter(f => f.endsWith('.json')).map(f => fs.statSync(path.join(PRJ, 'data', f)).mtimeMs));
    if (fs.statSync(dj).mtimeMs + 1000 < newest) { fail++; bad('assets/data.js 落后于 data/*.json —— 跑 node start.cjs build'); }
    else ok('data.js 不比 data/*.json 旧');
  }
  /* 版本口径：package.json 是唯一真源，core/calc.js 的引擎常量必须与它相等。
     不查这一条，就会出现 exe --version 报一个版本、界面「引擎 v」和导出 JSON 里的
     engine 字段报另一个版本——这类矛盾没人会在发布前主动去看。 */
  const pkgPath = [path.join(HERE, 'package.json'), path.join(PRJ, 'package.json')].filter((p) => fs.existsSync(p))[0];
  const calcPath = path.join(PRJ, 'core', 'calc.js');
  if (!pkgPath || !fs.existsSync(calcPath)) { fail++; bad('版本自检缺文件：package.json 或 core/calc.js 不在位'); }
  else {
    const pv = JSON.parse(fs.readFileSync(pkgPath, 'utf8')).version || '';
    const mv = fs.readFileSync(calcPath, 'utf8').match(/var VERSION\s*=\s*'([^']+)'/);
    if (!/^\d+\.\d+\.\d+$/.test(pv)) { fail++; bad('package.json 的 version 不是 x.y.z：' + pv); }
    else if (!mv) { fail++; bad('core/calc.js 里找不到 var VERSION 声明，无法核对版本口径'); }
    else if (mv[1] !== pv) { fail++; bad('版本漂移：package.json ' + pv + ' ≠ core/calc.js ' + mv[1] + '（两者必须一起升）'); }
    else ok('版本口径一致 v' + pv);
  }
  if (!quiet) ok('Node ' + process.version + ' · 源码指纹 ' + gitStamp());
  return fail === 0;
}

function cmdServe(port, open) {
  const handler = (req, res) => {
    const url = decodeURIComponent((req.url || '/').split('?')[0]);
    let p = path.normalize(path.join(PRJ, url === '/' ? 'index.html' : url));
    if (!p.startsWith(PRJ)) { res.writeHead(403).end('forbidden'); return; }
    if (fs.existsSync(p) && fs.statSync(p).isDirectory()) p = path.join(p, 'index.html');
    if (!fs.existsSync(p)) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }).end('404 ' + url); return; }
    res.writeHead(200, { 'Content-Type': MIME[path.extname(p).toLowerCase()] || 'application/octet-stream', 'Cache-Control': 'no-store' });
    fs.createReadStream(p).pipe(res);
  };
  return new Promise((resolve) => {
    const attempt = (p, left) => {
      const srv = http.createServer(handler);
      srv.once('error', (err) => {
        if (err.code === 'EADDRINUSE' && left > 0) { console.log('端口 ' + p + ' 被别的进程占着，顺延到 ' + (p + 1)); srv.close(); return attempt(p + 1, left - 1); }
        if (err.code === 'EADDRINUSE') { console.error('端口 ' + p + ' 起连续 20 个都被占用，用 node start.cjs serve <端口> 指定。'); process.exit(2); }
        console.error('起服务失败: ' + err.code + ' ' + err.message); process.exit(2);
      });
      srv.listen(p, '127.0.0.1', () => {
        const at = 'http://127.0.0.1:' + p + '/';
        console.log('已起服务 ' + at + '（no-store：改完刷新即生效，不用 Ctrl+F5）');
        console.log('服务根目录 ' + PRJ);
        if (open) cp.spawn('cmd', ['/c', 'start', '', at], { stdio: 'ignore', detached: true }).unref();
        resolve({ srv: srv, port: p });
      });
    };
    attempt(port, 20);
  });
}
function cmdTest() {
  const dir = path.join(PRJ, 'test');
  const list = fs.readdirSync(dir).filter(f => /^test-.*\.cjs$/.test(f));
  let pass = 0, failed = [];
  for (const f of list) {
    const r = cp.spawnSync(process.execPath, [path.join(dir, f)], { stdio: 'inherit', cwd: PRJ });
    if (r.status === 0) pass++; else failed.push(f);
  }
  console.log('\n聚合：' + pass + '/' + list.length + ' 套通过' + (failed.length ? '，失败: ' + failed.join(', ') : ''));
  return failed.length === 0;
}

function cmdBuild() {
  const r = cp.spawnSync(process.execPath, [path.join(PRJ, 'tools', 'build-data.cjs')], { stdio: 'inherit', cwd: PRJ });
  return r.status === 0;
}

function cmdPack(extra) {
  /* 壳优先用仓内 packer/（随仓演进、可 diff 可回溯），其次 PVCALC_SHELL，
     最后兼容仍把壳放在外部目录的老机器 */
  const candidates = [path.join(HERE, 'packer'), process.env.PVCALC_SHELL, 'D:\\WORK\\PV-Calc'].filter(Boolean);
  const shell = candidates.filter((d) => fs.existsSync(path.join(d, 'build.ps1')))[0];
  const bp = shell ? path.join(shell, 'build.ps1') : path.join(candidates[0], 'build.ps1');
  if (!shell) { bad('找不到打包壳（仓内 packer/ 缺失，也没设 PVCALC_SHELL）：' + bp); return false; }
  info('打包壳 ' + shell + ' · 源 ' + PRJ);
  /* 必须用 pwsh 7：build.ps1 / verify.ps1 是无 BOM UTF-8，Windows PowerShell 5.1 按 GBK 解码，中文串会吞掉引号导致语法错误 */
  const shellExe = cp.spawnSync('where', ['pwsh'], { stdio: 'ignore' }).status === 0 ? 'pwsh' : 'powershell';
  if (shellExe === 'powershell') bad('未找到 pwsh 7，退回 powershell：脚本里的中文可能乱码，建议装 pwsh');
  const a = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', bp, '-Src', PRJ].concat(extra);
  const r = cp.spawnSync(shellExe, a, { stdio: 'inherit' });
  if (r.status !== 0) { bad('build.ps1 退出码 ' + r.status); return false; }
  const vp = path.join(shell, 'verify.ps1');
  if (fs.existsSync(vp)) cp.spawnSync(shellExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', vp], { stdio: 'inherit' });
  return true;
}
function cmdStamp() {
  console.log('源码指纹  git ' + gitStamp() + '  @ ' + new Date().toISOString());
  RUNTIME.forEach(f => { const p = path.join(PRJ, f); if (fs.existsSync(p)) console.log('  ' + sha256(p) + '  ' + String(fs.statSync(p).size).padStart(7) + '  ' + f); });
  return true;
}

async function main() {
  const argv = process.argv.slice(2), cmd = argv[0] || 'go';
  const port = parseInt((argv[1] || process.env.PORT || '8765'), 10) || 8765;
  if (cmd === 'check') process.exit(cmdCheck(false) ? 0 : 1);
  if (cmd === 'test') process.exit(cmdTest() ? 0 : 1);
  if (cmd === 'build') process.exit(cmdBuild() ? 0 : 1);
  if (cmd === 'stamp') process.exit(cmdStamp() ? 0 : 1);
  if (cmd === 'serve') { await cmdServe(port, false); return; }
  if (cmd === 'pack') process.exit(cmdPack(argv.slice(1)) ? 0 : 1);
  if (cmd === '--help' || cmd === '-h') { console.log(fs.readFileSync(__filename, 'utf8').split('\n').slice(1, 22).join('\n').replace(/^ ?\*\/?|^ */gm, '')); return; }
  /* 默认：自检通过才起服务，起服务前把数据一致性确认一遍 */
  if (!cmdCheck(false)) { bad('自检未通过，已阻止启动。修完再跑，或直接用 node start.cjs serve 强起。'); process.exit(1); }
  await cmdServe(port, true);
}
main().catch(e => { console.error('启动失败: ' + e.message); process.exit(1); });