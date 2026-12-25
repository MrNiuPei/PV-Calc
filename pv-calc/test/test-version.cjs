/* =====================================================================
   版本口径契约测试
   只做一件事：package.json 是唯一真源，其余各处必须跟随，任何一处改漏就红。
   治的是真实踩过的坑——版本号曾同时写在 package.json(2.0.0)、build.ps1(1.6.0)、
   main.go(1.6.0)、calc.js(2.0.0) 四处，各自漂移，出现过 exe --version 报 2.1.0
   而包内引擎常量仍是 2.0.0。这种矛盾没人会在发布前主动去比对。
   兼容两种布局：git 仓（pv-calc/ 子目录 + packer/）与平铺发布副本（同级 main.go）。
   运行： node test/test-version.cjs
   =====================================================================*/
'use strict';
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
let pass = 0, fail = 0;
function eq(name, got, want) {
  if (got === want) pass++;
  else { fail++; console.log('FAIL  ' + name + '  got=' + JSON.stringify(got) + '  want=' + JSON.stringify(want)); }
}
/* 同一文件在两种布局下位置不同，按候选顺序取第一个存在的 */
function find() { return Array.prototype.slice.call(arguments).filter((f) => f && fs.existsSync(f))[0] || null; }
function readOf(p) { return p ? fs.readFileSync(p, 'utf8') : ''; }

/* 1. 真源自身 */
const pkgPath = find(path.join(root, 'package.json'), path.join(root, '..', 'package.json'));
eq('能定位到 package.json（两种布局皆可）', !!pkgPath, true);
const pkg = pkgPath ? JSON.parse(readOf(pkgPath)) : {};
eq('package.json 的 version 形如 x.y.z', /^\d+\.\d+\.\d+$/.test(pkg.version || ''), true);

/* 2. 引擎常量必须跟随真源（界面「引擎 v」与导出 JSON 的 engine 都读它） */
const mv = readOf(path.join(root, 'core', 'calc.js')).match(/var VERSION\s*=\s*'([^']+)'/);
eq('core/calc.js 声明了 var VERSION', !!mv, true);
eq('引擎版本 = package.json 版本', mv ? mv[1] : null, pkg.version);

/* 3. 打包壳不得再写死版本数字 */
const shDir = find(path.join(root, 'packer'), path.join(root, '..', 'packer'), root);
eq('能定位到打包壳目录', !!shDir, true);
const bp = readOf(find(path.join(shDir, 'build.ps1'), path.join(shDir, '..', 'build.ps1')));
eq('build.ps1 存在', bp.length > 0, true);
eq('build.ps1 的 Version 默认值为空串', /\[string\]\$Version = '',/.test(bp), true);
eq('build.ps1 不再硬编码 x.y.z 默认版本', /\[string\]\$Version = '\d+\.\d+/.test(bp), false);
eq('build.ps1 从 package.json 取版本', /ConvertFrom-Json/.test(bp), true);
eq('build.ps1 校验取到的版本号格式', /x\.y\.z/.test(bp), true);
const mg = readOf(find(path.join(shDir, 'main.go'), path.join(root, 'main.go'), path.join(root, '..', 'main.go')));
eq('main.go 存在', mg.length > 0, true);
eq('main.go 兜底版本是 dev 占位而非数字', /Version\s*=\s*"dev"/.test(mg), true);
eq('main.go 兜底值不含伪装用的数字版本', /Version\s*=\s*"\d+\.\d+/.test(mg), false);

/* 4. 自检闸门存在且会把漂移判为失败（不只要绿，要能红） */
const sj = readOf(find(path.join(root, 'start.cjs'), path.join(root, '..', 'start.cjs')));
eq('start.cjs 存在', sj.length > 0, true);
eq('check 里有版本漂移判定并计入 fail', /版本漂移/.test(sj) && /fail\+\+/.test(sj), true);
eq('漂移判定比较 pkgPath 与 var VERSION', /pkgPath[\s\S]{0,500}var VERSION/.test(sj), true);

console.log('\n版本口径契约测试： ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
