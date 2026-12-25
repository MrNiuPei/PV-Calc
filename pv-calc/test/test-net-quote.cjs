/* =====================================================================
   联网查价契约测试（Node 侧，不需要浏览器）
   锁住三件事：
     · 搜索词构造：品牌/型号优先，缺品牌退化为名称+规格，绝不出空关键词链接
     · 回填留痕：同一行重复回填只保留一条【联网参考价 …】，不叠加
     · 联网判定：navigator.onLine 与实测探针双判，onLine=false 直接离线且不发探针
   外加界面契约：离网折叠、区块不进打印稿、零外链、运行清单登记。
   运行： node test/test-net-quote.cjs
   =====================================================================*/
'use strict';
const fs = require('fs'), path = require('path');
const root = path.join(__dirname, '..');
const read = f => fs.readFileSync(path.join(root, f), 'utf8');
let pass = 0, fail = 0;
function eq(name, got, want) {
  const ok = Array.isArray(want) ? JSON.stringify(got) === JSON.stringify(want)
    : typeof want === 'number' ? got === want
    : got === want;
  if (ok) pass++; else { fail++; console.log('FAIL  ' + name + '  got=' + JSON.stringify(got) + '  want=' + JSON.stringify(want)); }
}
/* 内核缺失时逐条记失败，而不是 crash —— 红必须是「行为缺失」，不是「文件没找到」 */
let NetQ = null, loadErr = "";
try { NetQ = require(path.join(root, 'core', 'netq.js')); } catch (e) { loadErr = e.code || e.message; }
eq('联网查价内核 core/netq.js 可加载', !!NetQ, true);
function q(fn, a, b, c) {
  if (!NetQ || typeof NetQ[fn] !== "function") return undefined;
  try { return NetQ[fn](a, b, c); } catch (e) { return "THREW:" + e.message; }
}

/* 1. 平台入口：六个默认平台，id 唯一，关键词做了 URL 编码 */
const PS = (NetQ && NetQ.PLATFORMS) || [];
eq('默认平台数量 = 6', PS.length, 6);
eq('平台 id 齐备', ['jd', 'ali1688', 'taobao', 'baidu-b2b', 'hc360', 'pdd'].every(k => PS.some(p => p.id === k)), true);
eq('平台 id 不重复', new Set(PS.map(p => p.id)).size, PS.length);
eq('平台名非空', PS.every(p => p.name && p.name.length > 0), true);
const u1 = q('platformUrl', 'jd', '光伏组件 550W');
eq('platformUrl 已编码关键词', typeof u1 === 'string' && /%E5%85%89%E4%BC%8F/.test(u1), true);
eq('platformUrl 不残留空格', typeof u1 === 'string' && !/ /.test(u1), true);
eq('未知平台返回空串', q('platformUrl', 'nope', 'x'), '');

/* 2. 搜索词构造 */
eq('有品牌 → 品牌 + 规格', q('buildQuery', { brand: '隆基 LR5-72HPH', name: '光伏组件', spec: '550 Wp 单晶硅' }), '隆基 LR5-72HPH 550 Wp 单晶硅');
eq('无品牌 → 退化 名称 + 规格', q('buildQuery', { brand: '', name: '光伏组件', spec: '550 Wp 单晶硅' }), '光伏组件 550 Wp 单晶硅');
eq('品牌已含规格时不重复拼接', q('buildQuery', { brand: '光伏组件 550 Wp', name: '光伏组件', spec: '' }), '光伏组件 550 Wp');
eq('空白折叠为单空格', q('buildQuery', { brand: '  隆基   组件 ', name: '', spec: ' 550W ' }), '隆基 组件 550W');
eq('全空 → 空串', q('buildQuery', { brand: '', name: '', spec: '' }), '');
eq('缺字段的行不崩', q('buildQuery', {}), '');
eq('超长搜索词截断', String(q('buildQuery', { brand: 'x', name: 'y', spec: new Array(60).join('规格') })).length <= 80, true);

/* 3. 搜索直达链接集合 */
const links = q('searchLinks', { brand: '锦浪 GCI', name: '逆变器', spec: '3 kW' });
eq('每平台一条链接', Array.isArray(links) && links.length === 6, true);
eq('链接带平台名与 URL', links && links.every(x => x.name && /^https:\/\//.test(x.url)), true);
eq('链接关键词一致', links && links.every(x => /%E9%94%A6%E6%B5%AA/.test(x.url)), true);
eq('空搜索词不生成链接', q('searchLinks', { brand: '', name: '', spec: '' }), []);

/* 4. 回填留痕：幂等，不叠加 */
const tag1 = q('traceNote', '京东', '2026-12-25');
eq('留痕标记格式', tag1, '【联网参考价 京东 2026-12-25】');
eq('留痕追加到原备注后', q('mergeTrace', '含 BMS', tag1), '含 BMS ' + tag1);
eq('重复回填不叠加', q('mergeTrace', '含 BMS 【联网参考价 1688 2026-01-01】', tag1), '含 BMS ' + tag1);
eq('空备注只留标记', q('mergeTrace', '', tag1), tag1);
eq('非字符串备注不崩', typeof q('mergeTrace', null, tag1) === 'string', true);

/* 5. 联网判定：双判状态机 */
eq('onLine=false 直接离线', q('resolveOnline', false, [{ ok: true }]), 'offline');
eq('onLine=false 不发探针', q('shouldProbe', false), false);
eq('onLine=true 需探针确认', q('shouldProbe', true), true);
eq('探针任一可达即在线', q('resolveOnline', true, [{ ok: false }, { ok: true }]), 'online');
eq('探针全灭判离线', q('resolveOnline', true, [{ ok: false }, { ok: false }]), 'offline');
eq('未探测为 unknown', q('resolveOnline', true, []), 'unknown');
eq('onLine 缺失仍可用探针判定', q('resolveOnline', undefined, [{ ok: true }]), 'online');
eq('探针目标非空', Array.isArray(NetQ && NetQ.PROBE_TARGETS) && NetQ.PROBE_TARGETS.length >= 2, true);

/* 6. 数据层：BOM 行新增 brand 字段，三份数据副本同步 */
const D = JSON.parse(read('assets/data.json')).data;
const items = (D.defaults && D.defaults.bom && D.defaults.bom.items) || [];
eq('BOM 行数不为零', items.length > 0, true);
eq('每行都有 brand 键', items.every(x => Object.prototype.hasOwnProperty.call(x, 'brand')), true);
eq('brand 出厂留空（不预填未确认的品牌）', items.every(x => x.brand === ''), true);
const dj = read('assets/data.js');
eq('data.js 已含 brand 字段', (dj.match(/"brand":/g) || []).length >= items.length, true);
const dd = read(path.join('data', 'defaults.json'));
eq('源 defaults.json 已含 brand', (dd.match(/"brand":/g) || []).length >= items.length, true);

/* 7. 界面与运行契约 */
const html = read('index.html'), app = read('assets/app.js'), dict = read('assets/dict.js'), css = read('assets/styles.css');
eq('index.html 有联网查价挂载点', /id="netqBox"/.test(html), true);
eq('联网区块不进打印稿', /id="netqCard"[^>]*class|class="[^"]*no-print[^"]*"[^>]*id="netqCard"/.test(html) || /<section[^>]*id="netqCard"[^>]*no-print|<section[^>]*no-print[^>]*id="netqCard"/.test(html), true);
eq('index.html 引入 netq.js', /src="core\/netq\.js"/.test(html), true);
eq('app.js 使用 PVNetQ', /PVNetQ/.test(app), true);
eq('探针走 no-cors（不需要对方给 CORS 头）', /mode:\s*'no-cors'/.test(app), true);
eq('离网折叠状态入 DOM', /data-net-state/.test(app), true);
eq('回填按钮有动作标记', /data-netq-fill/.test(app), true);
eq('手动重测入口存在', /data-netq-recheck/.test(app), true);
eq('字典 BOM 增 brand 列', /COLS\.bom[\s\S]{0,400}\['brand'/.test(dict), true);
eq('calc 透传 brand', /brand:/.test(read('core/calc.js')), true);
eq('styles 有 netq 规则', /\.netq/.test(css), true);
/* start.cjs 的位置随布局变：git 仓里在 pv-calc 上一级，发布副本是平铺同级。
   只按一种布局找，另一处就会 ENOENT 直接 crash，而不是记一条失败。 */
const startCands = [path.join(root, 'start.cjs'), path.join(root, '..', 'start.cjs')];
const startPath = startCands.filter(f => fs.existsSync(f))[0];
eq('能定位到 start.cjs（两种布局皆可）', !!startPath, true);
eq('start.cjs 运行清单登记 netq.js', !!startPath && /core.{1,3}netq\.js/.test(fs.readFileSync(startPath, 'utf8')), true);
eq('仍然零外链', !/cdn|unpkg|jsdelivr|googleapis/i.test(html), true);
eq('空参考价不会被当成 0 元填入', /raw === "" \|\| !isFinite\(v\)/.test(app) && !/n\(inp && inp\.value, NaN\)/.test(app), true);
eq('回填后同步 BOM 单价格', /input\[data-c=/.test(app) && /cell\.value = v/.test(app), true);
eq('参考价输入只存草稿不重算', /data-nqp.*state\.bomDraft/.test(app.replace(/\s+/g,' ')) && /dataset\.nqp[\s\S]{0,160}return;/.test(app), true);
eq('联网区打字时不重建 DOM', /data-live-state/.test(app), true);
eq('留痕块打印可见', /class="only-print" id="bomSrcNote"/.test(html), true);
eq('离线时不渲染平台入口', /if \(netqState !== "online"\)/.test(app), true);
eq('离线判定不发探针', /shouldProbe\(navigator\.onLine\)/.test(app), true);
eq('网络翻转时界面跟随', /addEventListener\('offline'/.test(app) && /addEventListener\('online'/.test(app), true);


console.log('\n联网查价契约测试： ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
