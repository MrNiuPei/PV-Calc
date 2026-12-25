/* ==========================================================================
   联网查价内核（零依赖 · UMD）

   职责边界：只做纯逻辑——拼搜索词、生成平台直达链接、合并回填留痕、判定在线。
   不发请求、不解析电商页面。理由来自实测：
     · 京东对机器抓取 302 进风控页；1688 / 淘宝 / 爱采购 不返回 CORS 头。
       浏览器 fetch 取不到价格，故本功能只做「搜索直达 + 人工核价回填」。
     · navigator.onLine 只反映网卡状态，插网线无外网仍为 true，不能单独作判据。
   ========================================================================== */
(function (root, factory) {
  if (typeof module === 'object' && module.exports) { module.exports = factory(); }
  else { root.PVNetQ = factory(); }
}) (typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';

  /* 默认采购入口，URL = base + encodeURIComponent(关键词)。
     排序按工程料采购常用度：1688 与百度爱采购在前。 */
  var PLATFORMS = [
    { id: 'ali1688', name: '1688 阿里巴巴', base: 'https://s.1688.com/selloffer/offer_search.htm?keywords=' },
    { id: 'baidu-b2b', name: '百度爱采购', base: 'https://b2b.baidu.com/s?q=' },
    { id: 'jd', name: '京东', base: 'https://search.jd.com/Search?keyword=' },
    { id: 'taobao', name: '淘宝 / 天猫', base: 'https://s.taobao.com/search?q=' },
    { id: 'pdd', name: '拼多多', base: 'https://mobile.yangkeduo.com/search_result.html?search_key=' },
    { id: 'hc360', name: '慧聪网', base: 'https://www.hc360.com/s/search.html?q=' }
  ];

  /* 探针目标：任一可达即判定有公网。favicon 体积最小，且 no-cors 下不需要对方配合。 */
  var PROBE_TARGETS = ['https://www.baidu.com/favicon.ico', 'https://gw.alicdn.com/favicon.ico', 'https://www.taobao.com/favicon.ico'];

  var MAX_QUERY = 80;
  var TRACE_RE = /【联网参考价[^】]*】/g;

  function clean(s) { return String(s == null ? '' : s).replace(/\s+/g, ' ').trim(); }
  function byId(id) { for (var i = 0; i < PLATFORMS.length; i++) { if (PLATFORMS[i].id === id) return PLATFORMS[i]; } return null; }

  /* 搜索词：填了「品牌/型号」就用它加规格（型号本身足以定位品类，不再叠名称）；
     没填品牌退化为 名称 + 规格。两者皆空返回空串，由上层拒绝生成空关键词链接。 */
  function buildQuery(item) {
    var it = item || {};
    var head = clean(it.brand) || clean(it.name);
    var spec = clean(it.spec);
    var out = head && spec ? head + ' ' + spec : (head || spec);
    return out.length > MAX_QUERY ? out.slice(0, MAX_QUERY).trim() : out;
  }

  function platformUrl(id, kw) {
    var p = byId(id);
    return p ? p.base + encodeURIComponent(kw) : '';
  }

  /* 一行给出各平台直达链接；关键词为空返回空数组，绝不生成「搜全部」的废链接 */
  function searchLinks(item, platforms) {
    var kw = buildQuery(item);
    if (!kw) return [];
    var list = platforms && platforms.length ? platforms : PLATFORMS;
    return list.map(function (p) {
      return { id: p.id, name: p.name, url: platformUrl(p.id, kw), query: kw };
    });
  }

  /* 回填留痕：整段用【】包住，重复回填时替换而不是越堆越长 */
  function traceNote(platformName, dateStr) {
    return '【联网参考价 ' + clean(platformName) + ' ' + clean(dateStr) + '】';
  }
  function hasTrace(note) { return /【联网参考价[^】]*】/.test(String(note == null ? '' : note)); }
  function mergeTrace(note, tag) {
    var base = clean(String(note == null ? '' : note).replace(TRACE_RE, ' '));
    return base ? base + ' ' + tag : tag;
  }

  /* 双判状态机：onLine=false 直接离线（省掉无用的探针）；
     onLine=true 只说明网卡在，必须探针确认；没探过是 unknown，界面不得当成在线。 */
  function resolveOnline(onLineFlag, probeResults) {
    if (onLineFlag === false) return "offline";
    var rs = probeResults || [];
    if (!rs.length) return "unknown";
    for (var i = 0; i < rs.length; i++) { if (rs[i] && rs[i].ok) return "online"; }
    return "offline";
  }
  function shouldProbe(onLineFlag) { return onLineFlag !== false; }

  return {
    PLATFORMS: PLATFORMS, PROBE_TARGETS: PROBE_TARGETS, TRACE_RE: TRACE_RE,
    buildQuery: buildQuery, platformUrl: platformUrl, searchLinks: searchLinks,
    traceNote: traceNote, mergeTrace: mergeTrace, hasTrace: hasTrace,
    resolveOnline: resolveOnline, shouldProbe: shouldProbe, clean: clean
  };
});
