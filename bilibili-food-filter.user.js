// ==UserScript==
// @name         B站首页美食过滤器
// @namespace    https://local/bilibili-food-filter
// @version      1.4.3
// @description  在首页渲染/加载阶段过滤美食类视频（不留白），可选低频自动"不感兴趣"
// @author       local
// @match        https://www.bilibili.com/*
// @match        http://www.bilibili.com/*
// @run-at       document-start
// @grant        none
// @license      MIT
// ==/UserScript==

/*
 * 工作原理（四层）
 * ----------------
 * 1) 首屏是服务端渲染：HTML 里已有卡片，数据在 window.__pinia.feed 里，
 *    不经过 fetch。所以要对已渲染卡片做 DOM 清扫，并从 __pinia 里取
 *    id(aid)/owner.mid/track_id 用于负反馈。
 * 2) 下滑/换一换才走 fetch：/x/web-interface/wbi/index/top/feed/rcmd，
 *    响应 data.item[] 同时带 id、bvid、owner.mid、track_id、title。
 *    在数据交给 Vue 之前把命中条目删掉，网格会自动重排（实测无留白）。
 * 3) 分区校验：关键词会漏（"洋葱工厂""赶海"）也会误判（"蛋糕店"其实是故事片）。
 *    对不确定的卡片按 bvid 查一次 /x/web-interface/view 拿 tid，
 *    命中美食区 {76,211,212,213,214,215} 就隐藏，证明不是美食就还原。
 *    结果永久缓存在 localStorage，一个视频只查一次。
 * 4) 兜底：MutationObserver 监听新插入的卡片，防止前端改渲染路径时漏网。
 *
 * 关于"不感兴趣"：接口 /x/web-interface/feedback/dislike 即使未登录、
 * csrf 无效也返回 code:0，无法用它判断是否真的生效。因此默认关闭，
 * 先用"仅记录"观察误判，再决定是否开启。
 */

(function () {
  'use strict';

  /* ============================ 配置 ============================ */

  const CFG_KEY = 'bff:config:v1';
  const STATE_KEY = 'bff:state:v1';

  const DEFAULTS = {
    hide: true,              // 是否过滤命中条目
    strict: true,            // 是否用分区 tid 复核（每个视频最多查一次，结果本地缓存）
    dislike: 'off',          // 新装默认值；实际值由面板写入 localStorage 后覆盖（见 cfg 的 Object.assign）
    maxPerPage: 0,           // 0 = 不限（隐藏即反馈，不设每页上限）
    maxPerDay: 0,            // 0 = 不限
    backfillMax: 0,          // 0 = 不限（补齐所有 counted - seen）
    minGapMs: 3000,
    maxGapMs: 8000,
    showBadge: true,
    extraKeywords: [],
    extraNegative: [],       // 学习出来的"例外词"（命中则降分），如 吃亏/菜单栏
    upBlacklist: [],
    titleWhitelist: []
  };

  function loadJSON(key, fallback) {
    try {
      const v = JSON.parse(localStorage.getItem(key) || 'null');
      return v && typeof v === 'object' ? v : fallback;
    } catch (e) {
      return fallback;
    }
  }

  const cfg = Object.assign({}, DEFAULTS, loadJSON(CFG_KEY, {}));

  // 明确要求：不限量。覆盖旧配置里的任何值（0 = 不限）。
  cfg.maxPerPage = 0;
  cfg.maxPerDay = 0;
  cfg.backfillMax = 0;
  const state = Object.assign(
    { day: '', matched: 0, total: 0, disliked: 0, llmCount: 0, seen: [], matchedIds: [] },
    loadJSON(STATE_KEY, {})
  );
  const seen = new Set(Array.isArray(state.seen) ? state.seen : []);            // 已发过负反馈的 bvid
  const counted = new Set(Array.isArray(state.matchedIds) ? state.matchedIds : []); // 已计入统计的 bvid

  function saveCfg() {
    try { localStorage.setItem(CFG_KEY, JSON.stringify(cfg)); } catch (e) {}
  }
  saveCfg();   // 把"不限量"写回存储，面板与后续逻辑都以 0 为准
  function saveState() {
    state.seen = Array.from(seen).slice(-3000);
    state.matchedIds = Array.from(counted).slice(-2000);
    try { localStorage.setItem(STATE_KEY, JSON.stringify(state)); } catch (e) {}
  }

  // 调试：localStorage['bff:force-all']='1' 后所有条目都判定为美食，用来验证链路
  const FORCE_ALL = (function () {
    try { return localStorage.getItem('bff:force-all') === '1'; } catch (e) { return false; }
  })();

  /* ============================ 词表 ============================ */

  const STRONG = [
    '吃播', '探店', '美食', '食谱', '菜谱', '做饭', '下厨', '厨艺', '家常菜', '私房菜',
    '减脂餐', '空气炸锅', '烘焙', '试吃', '试喝', '吃一口', '深夜放毒', '碳水炸弹',
    '食欲', '小吃', '路边摊', '苍蝇馆子', '卤味', '腌制', '食材', '菜市场', '干饭',
    '料理', '烹饪', '吃货', '大厨', '小厨', '厨房', '下饭菜', '吃什么', '好吃', '难吃',
    '吃不起', '吃一顿', '一顿饭', '吃饭', '好喝'
  ];

  const MEDIUM = [
    '火锅', '烧烤', '烤串', '撸串', '麻辣烫', '螺蛳粉', '米线', '拉面', '寿司', '烤肉',
    '自助', '夜宵', '早餐', '午餐', '晚餐', '食堂', '甜品', '奶茶', '蛋糕', '炸鸡',
    '汉堡', '披萨', '泡面', '速食', '零食', '牛排', '海鲜', '煲汤', '炖汤', '炒菜',
    '蒸菜', '凉菜', '主食', '米饭', '面条', '饺子', '包子', '馒头', '汤圆', '月饼',
    '粽子', '麻辣香锅', '黄焖鸡', '卤肉饭', '蛋炒饭', '三明治', '沙拉', '便当', '外卖',
    '烤鸭', '小龙虾', '串串', '冒菜', '砂锅', '铁板', '煎饼', '油条', '豆浆', '羊汤',
    '牛肉面', '炸酱面', '馄饨', '烧麦', '肠粉', '煲仔饭', '面馆',
    // 2026-11-30 按真实首页样本补充：这些词能覆盖"吃草/吃遍/吃4种"这类标题
    '吃', '盒饭', '米粉', '嗦粉', '红烧', '烤肠', '烤蛋', '鹅头', '米其林', '硬菜',
    '排骨', '鲫鱼', '碳水', '馋', '逛吃', '菜单', '三文鱼',
    '山姆', '开市客', '萨莉亚', '盒马', '胖东来'
  ];

  const NEGATIVE = [
    '吃鸡', '吃瓜', '烤机', '炸裂', '爆炸', '炸服', '饭圈', '菜鸟', '外卖员',
    '显卡', '装机', '游戏', '攻略', '抽卡', '赛事', '电竞', '三角洲', 'CS2', '瓦罗兰特',
    '电影解说', '番剧', '鬼畜', '编程', '算法', '考研', '数学', '物理', '化学',
    // 防止新增词误伤
    '菜单栏', '自助游', '自助银行', '自助值机', '自助洗车', '自助棋牌', '米其林轮胎',
    // "吃" 的俗语/引申义，避免把"吃亏/吃惊"当成美食
    '吃亏', '吃惊', '吃力', '吃香', '吃醋', '吃透', '吃官司', '吃闭门羹',
    '吃软饭', '吃回扣', '吃老本', '吃紧', '吃重'
  ];

  function hitsOf(text, table, weight) {
    let score = 0;
    const hits = [];
    for (let i = 0; i < table.length; i++) {
      const k = table[i];
      if (k && text.indexOf(k) !== -1) {
        score += weight;
        hits.push(k);
      }
    }
    return { score: score, hits: hits };
  }

  function classify(item) {
    const title = String(item.title || '');
    const owner = item.owner || {};
    const up = String(owner.name || '');
    const mid = String(owner.mid || '');
    const text = title + ' ' + up;

    if (FORCE_ALL) return { food: true, score: 99, hits: ['FORCE_ALL'] };

    for (let i = 0; i < cfg.upBlacklist.length; i++) {
      const x = String(cfg.upBlacklist[i] || '');
      if (x && (x === mid || (up && up.indexOf(x) !== -1))) {
        return { food: true, score: 99, hits: ['up:' + x] };
      }
    }

    for (let i = 0; i < cfg.titleWhitelist.length; i++) {
      const k = String(cfg.titleWhitelist[i] || '');
      if (k && title.indexOf(k) !== -1) return { food: false, score: 0, hits: ['白名单:' + k] };
    }

    if (item.is_followed === 1) return { food: false, score: 0, hits: ['已关注'] };

    let score = 0;
    const hits = [];

    for (let i = 0; i < cfg.extraKeywords.length; i++) {
      const k = String(cfg.extraKeywords[i] || '');
      if (k && title.indexOf(k) !== -1) {
        score += 3;
        hits.push('+' + k);
      }
    }

    const a = hitsOf(text, STRONG, 3);
    score += a.score;
    hits.push.apply(hits, a.hits);

    const b = hitsOf(text, MEDIUM, 2);
    score += b.score;
    hits.push.apply(hits, b.hits);

    const n = hitsOf(text, NEGATIVE, -4);
    score += n.score;
    for (let i = 0; i < n.hits.length; i++) hits.push('-' + n.hits[i]);

    if (cfg.extraNegative && cfg.extraNegative.length) {
      const en = hitsOf(text, cfg.extraNegative, -4);
      score += en.score;
      for (let i = 0; i < en.hits.length; i++) hits.push('-' + en.hits[i]);
    }

    return { food: score >= 2, score: score, hits: hits };
  }

  /* ============================ 分区校验（tid） ============================ */

  // B站美食圈及其子分区。首页推荐接口不返回分区，只有视频详情接口返回 tid，
  // 所以对不确定的卡片按需查一次 /x/web-interface/view，结果永久缓存在本地。
  const FOOD_TIDS = { 76: 1, 211: 1, 212: 1, 213: 1, 214: 1, 215: 1 };
  const TID_KEY = 'bff:tid:v1';
  const TID_MAX_PER_PAGE = 80;

  let tidCache = loadJSON(TID_KEY, {});
  let tidSent = 0;
  let tidTimer = null;
  const tidQueue = [];
  const tidWait = new Map();

  function saveTid() {
    const keys = Object.keys(tidCache);
    if (keys.length > 3000) {
      const trimmed = {};
      for (let i = keys.length - 3000; i < keys.length; i++) trimmed[keys[i]] = tidCache[keys[i]];
      tidCache = trimmed;
    }
    try { localStorage.setItem(TID_KEY, JSON.stringify(tidCache)); } catch (e) {}
  }

  function pumpTid() {
    if (tidTimer || !tidQueue.length) return;
    if (tidSent >= TID_MAX_PER_PAGE) return;
    if (!isHome()) return;

    tidTimer = setTimeout(function () {
      tidTimer = null;
      const bvid = tidQueue.shift();
      if (!bvid) return;
      tidSent++;

      fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), {
        credentials: 'include'
      })
        .then(function (r) { return r.json(); })
        .then(function (j) {
          const tid = j && j.code === 0 && j.data ? j.data.tid : -1;
          tidCache[bvid] = tid;
          saveTid();
          const cbs = tidWait.get(bvid) || [];
          tidWait.delete(bvid);
          for (let i = 0; i < cbs.length; i++) {
            try { cbs[i](tid); } catch (e) {}
          }
        })
        .catch(function () {
          const cbs = tidWait.get(bvid) || [];
          tidWait.delete(bvid);
          for (let i = 0; i < cbs.length; i++) {
            try { cbs[i](-1); } catch (e) {}
          }
        })
        .then(pumpTid);
    }, 350);
  }

  function wantTid(bvid, cb) {
    if (!bvid) return;
    if (tidCache[bvid] !== undefined) {
      cb(tidCache[bvid]);
      return;
    }
    if (tidWait.has(bvid)) {
      tidWait.get(bvid).push(cb);
      return;
    }
    tidWait.set(bvid, [cb]);
    tidQueue.push(bvid);
    pumpTid();
  }

  /* ============================ 大模型判定 ============================ */

  const LLM_KEY = 'bff:llm:v1';
  const LLM_CACHE_KEY = 'bff:llm-cache:v1';

  const LLM_DEFAULTS = {
    enabled: false,
    baseUrl: 'https://api.deepseek.com/v1',
    apiKey: '',
    model: '',
    batchSize: 20,
    maxPerPage: 0,      // 0 = 不限
    maxPerDay: 0,       // 0 = 不限
    timeoutMs: 25000
  };

  const llm = Object.assign({}, LLM_DEFAULTS, loadJSON(LLM_KEY, {}));
  // 旧默认值迁移：300 / 40 曾是默认额度，升级后改为不限
  if (llm.maxPerDay === 300) llm.maxPerDay = 0;
  if (llm.maxPerPage === 40) llm.maxPerPage = 0;
  let llmCache = loadJSON(LLM_CACHE_KEY, {});   // bvid -> 1(美食) | 0(不是)
  const llmStats = { sent: 0, failed: 0, lastError: '' };

  function saveLLM() {
    try { localStorage.setItem(LLM_KEY, JSON.stringify(llm)); } catch (e) {}
  }
  function saveLLMCache() {
    const keys = Object.keys(llmCache);
    if (keys.length > 3000) {
      const trimmed = {};
      for (let i = keys.length - 3000; i < keys.length; i++) trimmed[keys[i]] = llmCache[keys[i]];
      llmCache = trimmed;
    }
    try { localStorage.setItem(LLM_CACHE_KEY, JSON.stringify(llmCache)); } catch (e) {}
  }

  function apiBase() {
    let b = String(llm.baseUrl || '').trim().replace(/\/+$/, '');
    b = b.replace(/\/chat\/completions$/i, '');
    return b;
  }

  const LLM_PROMPT = [
    '你是视频标题分类器。判断每条 B 站视频标题是否属于「美食内容」。',
    '',
    '算作美食：吃播、探店、做饭/厨艺教程、食谱、食材或食品测评、餐厅/小吃/夜宵/外卖、烘焙甜品饮品、',
    '买菜/超市食品新品试吃、海鲜或农产品的烹饪与食用、以吃为主题的 vlog、赶海/采摘后烹饪食用。',
    '',
    '不算美食：游戏、影视解说、动漫、汽车、数码、体育、新闻、科普、纯种植养殖、纯捕捞展示（不涉及食用）、',
    '宠物、搞笑、音乐舞蹈、学习编程等。标题有歧义时倾向判为「不算」。',
    '',
    '输入格式：每行「编号. 标题 | UP:名字」。',
    '只输出一个 JSON 对象，不要解释、不要 markdown：{"food":[编号,...]}',
    '编号从 1 开始，只列出判为美食的编号。没有则输出 {"food":[]}。'
  ].join('\n');

  function parseFoodIndexes(text) {
    const s = String(text || '');
    let obj = null;
    const m = s.match(/\{[\s\S]*\}/);
    if (m) {
      try { obj = JSON.parse(m[0]); } catch (e) {}
    }
    let arr = obj && (obj.food || obj.items || obj.food_ids);
    if (!Array.isArray(arr)) {
      const m2 = s.match(/\[[\d,\s]*\]/);
      if (m2) {
        try { arr = JSON.parse(m2[0]); } catch (e) {}
      }
    }
    const set = new Set();
    if (Array.isArray(arr)) {
      for (let i = 0; i < arr.length; i++) {
        const n = Number(arr[i]);
        if (isFinite(n) && n > 0) set.add(n);
      }
    }
    return set;
  }

  function chat(messages, timeoutMs) {
    const ctrl = new AbortController();
    const timer = setTimeout(function () { ctrl.abort(); }, timeoutMs || llm.timeoutMs);

    return fetch(apiBase() + '/chat/completions', {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Authorization': 'Bearer ' + llm.apiKey
      },
      body: JSON.stringify({
        model: llm.model,
        temperature: 0,
        messages: messages
      }),
      signal: ctrl.signal
    })
      .then(function (r) {
        return r.text().then(function (t) {
          if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + t.slice(0, 160));
          const j = JSON.parse(t);
          return j && j.choices && j.choices[0] && j.choices[0].message
            ? String(j.choices[0].message.content || '')
            : '';
        });
      })
      .finally(function () { clearTimeout(timer); });
  }

  function callLLM(batch) {
    const lines = batch.map(function (b, i) {
      return (i + 1) + '. ' + b.title + (b.up ? ' | UP:' + b.up : '');
    }).join('\n');

    return chat([
      { role: 'system', content: LLM_PROMPT },
      { role: 'user', content: lines }
    ], llm.timeoutMs).then(function (content) {
      const nums = parseFoodIndexes(content);
      const map = {};
      for (let i = 0; i < batch.length; i++) map[batch[i].bvid] = nums.has(i + 1);
      return map;
    });
  }

  const llmQueue = [];
  const llmWait = new Map();
  let llmTimer = null;
  let llmInFlight = false;
  let llmCooldownUntil = 0;

  function scheduleLLM() {
    if (llmTimer || llmInFlight) return;
    if (Date.now() < llmCooldownUntil) return;
    llmTimer = setTimeout(flushLLM, 400);
  }

  function flushLLM() {
    llmTimer = null;
    if (llmInFlight || !llmQueue.length) return;
    if (!llm.enabled || !llm.apiKey || !llm.model) return;

    rollDay();
    if (llm.maxPerDay > 0 && state.llmCount >= llm.maxPerDay) return;

    const capPerPage = llm.maxPerPage > 0 ? llm.maxPerPage : Infinity;
    const take = Math.max(1, Math.min(Number(llm.batchSize) || 20, capPerPage));
    const batch = llmQueue.splice(0, take);
    if (!batch.length) return;

    llmInFlight = true;
    callLLM(batch)
      .then(function (map) {
        llmInFlight = false;
        llmStats.sent += batch.length;

        for (let i = 0; i < batch.length; i++) {
          const b = batch[i];
          const v = map[b.bvid];
          if (v === undefined) continue;
          llmCache[b.bvid] = v ? 1 : 0;
          const cbs = llmWait.get(b.bvid) || [];
          llmWait.delete(b.bvid);
          for (let k = 0; k < cbs.length; k++) {
            try { cbs[k](!!v); } catch (e) {}
          }
        }

        saveLLMCache();
        state.llmCount += batch.length;
        saveState();
        renderBadge();
        scheduleLLM();
      })
      .catch(function (e) {
        llmInFlight = false;
        llmStats.failed += batch.length;
        llmStats.lastError = String(e && e.message || e).slice(0, 120);
        llmCooldownUntil = Date.now() + 60000;
        console.warn('[BFF] 大模型判定失败，60 秒后重试：', llmStats.lastError);
        for (let i = 0; i < batch.length; i++) llmWait.delete(batch[i].bvid);
        renderBadge();
      });
  }

  function wantLLM(item, cb) {
    const bvid = String(item.bvid || '');
    if (!bvid) return;

    if (llmCache[bvid] !== undefined) {
      cb(!!llmCache[bvid]);
      return;
    }
    if (llmWait.has(bvid)) {
      llmWait.get(bvid).push(cb);
      return;
    }
    llmWait.set(bvid, [cb]);
    llmQueue.push({
      bvid: bvid,
      title: String(item.title || ''),
      up: String((item.owner && item.owner.name) || '')
    });
    scheduleLLM();
  }

  function llmVerdictOf(bvid) {
    const v = llmCache[bvid];
    return v === undefined ? undefined : !!v;
  }

  /* ============================ 负反馈 ============================ */

  const queue = [];
  let pumpTimer = null;
  let sentThisPage = 0;

  function today() {
    const d = new Date();
    return d.getFullYear() + '-' + (d.getMonth() + 1) + '-' + d.getDate();
  }

  function rollDay() {
    const d = today();
    if (state.day !== d) {
      state.day = d;
      state.matched = 0;
      state.disliked = 0;
      state.llmCount = 0;
    }
  }

  function cookie(name) {
    const m = document.cookie.match(new RegExp('(?:^|; )' + name + '=([^;]*)'));
    return m ? decodeURIComponent(m[1]) : '';
  }

  // SESSDATA 是 HttpOnly，document.cookie 读不到（v1.3.0 的 bug：登录判断永远 false）。
  // 能读到的只有 bili_jct（CSRF token）。登录态改用 /x/web-interface/nav 校验一次并缓存。
  let loginChecked = false;
  let loginOk = false;
  let loginPending = null;

  function hasCsrf() {
    return !!cookie('bili_jct');
  }

  function ensureLogin() {
    if (loginChecked) return Promise.resolve(loginOk);
    if (loginPending) return loginPending;

    loginPending = fetch('https://api.bilibili.com/x/web-interface/nav', { credentials: 'include' })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        loginOk = !!(j && j.data && j.data.isLogin);
        loginChecked = true;
        return loginOk;
      })
      .catch(function () { return false; })
      .then(function (v) {
        loginPending = null;
        return v;
      });

    return loginPending;
  }

  function sendDislike(item) {
    const csrf = cookie('bili_jct');
    if (!csrf) return Promise.resolve(false);

    const body = new URLSearchParams();
    body.set('app_id', '100');
    body.set('platform', '5');
    body.set('from_spmid', '');
    body.set('spmid', '333.1007.0.0');
    body.set('goto', 'av');
    body.set('id', String(item.id));                       // 推荐数据里的 id 就是 aid
    body.set('mid', String((item.owner && item.owner.mid) || 0));
    body.set('track_id', String(item.track_id || ''));
    body.set('feedback_page', '1');
    body.set('reason_id', '1');                            // 网页端只有"内容不感兴趣"
    body.set('csrf', csrf);

    return fetch('https://api.bilibili.com/x/web-interface/feedback/dislike', {
      method: 'POST',
      credentials: 'include',
      headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
      body: body.toString()
    })
      .then(function (r) { return r.json(); })
      .then(function (j) {
        const ok = !!(j && j.code === 0);
        console.info('[BFF] 负反馈', ok ? '已提交' : '失败', item.bvid, j);
        return ok;
      })
      .catch(function (e) {
        console.warn('[BFF] 负反馈异常', e);
        return false;
      });
  }

  const dislikeStats = { sent: 0, failed: 0, skippedLogin: 0, skippedCap: 0 };
  const dryLogged = new Set();
    const failedAt = new Map();   // bvid -> 失败时间，10 分钟内不重试

  function pump() {
    if (pumpTimer || !queue.length) return;
    const span = Math.max(1, cfg.maxGapMs - cfg.minGapMs);
    const gap = cfg.minGapMs + Math.floor(Math.random() * span);

    pumpTimer = setTimeout(function () {
      pumpTimer = null;
      const item = queue.shift();
      if (!item) return;

      ensureLogin().then(function (ok) {
        if (!ok) return 'skip';
        return sendDislike(item);
      }).then(function (res) {
        if (res === 'skip') {
          seen.delete(item.bvid);
          saveState();
          dislikeStats.skippedLogin++;
          logDecision(item, {}, 'skip-not-login');
        } else if (res === true) {
          sentThisPage++;
          state.disliked++;
          dislikeStats.sent++;
          saveState();
          renderBadge();
        } else {
          seen.delete(item.bvid);
          saveState();
          dislikeStats.failed++;
          failedAt.set(item.bvid, Date.now());
        }
        pump();
      });
    }, gap);
  }

  function enqueueDislike(item, verdict) {
    if (cfg.dislike === 'off') return;

    rollDay();
    const bvid = String(item.bvid || '');
    if (!item.id || !bvid) return;

    if (cfg.dislike === 'dry') {
      if (dryLogged.has(bvid)) return;
      dryLogged.add(bvid);
      logDecision(item, verdict, 'would-dislike');
      return;
    }

    if (seen.has(bvid)) return;

    const lastFail = failedAt.get(bvid);
    if (lastFail && Date.now() - lastFail < 600000) return;

    // 0 = 不限；只有配置成正整数时才生效
    const cap = Number(cfg.maxPerPage) || 0;
    if (cap > 0 && sentThisPage >= cap) {
      dislikeStats.skippedCap++;
      return;
    }
    if (Number(cfg.maxPerDay) > 0 && state.disliked >= cfg.maxPerDay) {
      dislikeStats.skippedCap++;
      return;
    }
    if (!hasCsrf()) {
      dislikeStats.skippedLogin++;
      logDecision(item, verdict, 'skip-not-login');
      return;
    }

    seen.add(bvid);
    saveState();
    queue.push(item);
    pump();
  }

  /* ============================ 补发历史反馈 ============================ */

  // 旧版本只记了 bvid，没记 track_id。补发时用 bvid 换 aid/mid/tid，
  // track_id 传空（官方前端对缺失值就是空字符串），并且只对确认在美食区的条目发送。
  let backfilling = false;

  function sleep(ms) {
    return new Promise(function (resolve) { setTimeout(resolve, ms); });
  }

  function backfill(statusEl) {
    if (backfilling) return;

    const ids = Array.from(counted);
    const rawMax = Number(cfg.backfillMax) || 0;
    const max = rawMax > 0 ? rawMax : Infinity;   // 0 = 不限
    let checked = 0;
    let sent = 0;
    let skipped = 0;
    let failed = 0;

    const setStatus = function (msg) {
      if (statusEl) statusEl.textContent = msg;
      console.info('[BFF] 补发', msg);
    };

    if (!ids.length) {
      setStatus('没有历史记录');
      return;
    }
    if (!hasCsrf()) {
      setStatus('未登录（读不到 bili_jct），无法补发');
      return;
    }

    backfilling = true;

    (async function () {
      setStatus('补发中：0 / ' + ids.length);

      for (let i = 0; i < ids.length; i++) {
        if (sent >= max) break;

        const bvid = ids[i];
        if (seen.has(bvid)) continue;

        try {
          const j = await fetch('https://api.bilibili.com/x/web-interface/view?bvid=' + encodeURIComponent(bvid), {
            credentials: 'include'
          }).then(function (r) { return r.json(); });

          checked++;

          if (!j || j.code !== 0 || !j.data) {
            skipped++;
          } else if (!FOOD_TIDS[j.data.tid]) {
            skipped++;   // 旧版误判，或本来就不是美食区
          } else {
            seen.add(bvid);   // 先占位，避免和页面队列重复发送
            saveState();

            const ok = await sendDislike({
              id: j.data.aid,
              bvid: bvid,
              owner: { mid: j.data.owner && j.data.owner.mid },
              track_id: ''
            });

            if (ok) {
              state.disliked++;
              dislikeStats.sent++;
              sent++;
              saveState();
              renderBadge();
            } else {
              seen.delete(bvid);
              saveState();
              failed++;
            }
          }
        } catch (e) {
          failed++;
        }

        setStatus('补发中：已发 ' + sent + ' · 跳过 ' + skipped + ' · 失败 ' + failed + ' · 已查 ' + checked);
        await sleep(2200 + Math.floor(Math.random() * 1800));
      }

      setStatus('完成：发送 ' + sent + ' 条，跳过 ' + skipped + '，失败 ' + failed);
      backfilling = false;
    })();
  }

  /* ============================ 统计与日志 ============================ */

  const decisionLog = [];

  function logDecision(item, verdict, action) {
    const entry = {
      time: new Date().toLocaleTimeString(),
      title: String(item.title || '').slice(0, 60),
      up: String((item.owner && item.owner.name) || ''),
      bvid: String(item.bvid || ''),
      score: verdict.score,
      hits: verdict.hits,
      action: action
    };
    decisionLog.push(entry);
    if (decisionLog.length > 100) decisionLog.shift();
    if (action.indexOf('hide') === -1 && action.indexOf('match') === -1) {
      console.info('[BFF]', action, entry);
    }
  }

  function noteMatch(item) {
    const bvid = String(item.bvid || '');
    if (!bvid || counted.has(bvid)) return false;
    counted.add(bvid);
    rollDay();
    state.matched++;
    state.total++;
    return true;
  }

  /* ============================ 统一处理 ============================ */

  /* ============================ 关键词学习（增量） ============================ */

  // 分区/大模型的每个判定都是一条免费标签。每条标签只学习一次（m 标记），
  // 统计量在 bff:mine 里累计，所以是增量学习，不是每次重跑全量。
  const LABELS_KEY = 'bff:labels:v1';
  const MINE_KEY = 'bff:mine:v1';

  let labels = loadJSON(LABELS_KEY, []);
  if (!Array.isArray(labels)) labels = [];

  let mineState = loadJSON(MINE_KEY, { counts: {}, cand: {} });
  if (!mineState || typeof mineState !== 'object') mineState = { counts: {}, cand: {} };
  if (!mineState.counts) mineState.counts = {};
  if (!mineState.cand) mineState.cand = {};
  if (!mineState.kwFp) mineState.kwFp = {};     // 关键词 -> 被否决次数
  if (!mineState.exBg) mineState.exBg = {};     // 例外短语 -> 出现次数

  function saveLabels() {
    try { localStorage.setItem(LABELS_KEY, JSON.stringify(labels.slice(-400))); } catch (e) {}
  }

  function saveMineState() {
    const keys = Object.keys(mineState.counts);
    if (keys.length > 6000) {
      const kept = {};
      for (let i = 0; i < keys.length; i++) {
        const c = mineState.counts[keys[i]];
        if (c.p >= 2 || (c.p >= 1 && c.n === 0)) kept[keys[i]] = c;
      }
      mineState.counts = kept;
    }
    try { localStorage.setItem(MINE_KEY, JSON.stringify(mineState)); } catch (e) {}
  }

  const SOURCE_RANK = { tid: 1, llm: 2 };

  function isRealHit(h) {
    return !!h && h.charAt(0) !== '-' && h.indexOf(':') === -1 && h.charAt(0) !== '白';
  }

  // FP（关键词命中、复核否决）：精度问题，单样本立即处理。
  // 动作不是删词，而是"把这条标题加白 + 记录归因 + 收集例外短语"。
  function handleFalsePositive(title, hits) {
    const wl = cfg.titleWhitelist;
    if (wl.indexOf(title) === -1) {
      wl.push(title);
      if (wl.length > 200) wl.splice(0, wl.length - 200);
      saveCfg();
    }

    mineState.kwFp = mineState.kwFp || {};
    mineState.exBg = mineState.exBg || {};

    for (let i = 0; i < hits.length; i++) {
      const h = hits[i];
      mineState.kwFp[h] = (mineState.kwFp[h] || 0) + 1;

      const idx = title.indexOf(h);
      if (idx < 0) continue;

      const variants = [];
      if (idx > 0) variants.push(title.slice(idx - 1, idx + 1));
      if (idx + h.length < title.length) variants.push(title.slice(idx, idx + h.length + 1));

      for (let k = 0; k < variants.length; k++) {
        const v = variants[k];
        if (!/^[\u4e00-\u9fa5]+$/.test(v)) continue;
        if (existingKeywords().has(v)) continue;

        const c = mineState.counts[v];
        if (c && c.p > 0) continue;   // 在美食标题里出现过，不能当例外词
        mineState.exBg[v] = (mineState.exBg[v] || 0) + 1;
      }
    }

    saveMineState();
  }

  function addLabel(title, food, source, kwFood, hits) {
    const t = String(title || '').trim();
    if (!t) return;

    const h = (Array.isArray(hits) ? hits : []).filter(isRealHit).slice(0, 4);

    for (let i = 0; i < labels.length; i++) {
      if (labels[i].t !== t) continue;

      // 同标题只保留更强的来源（llm > tid），升级后重新学习
      const oldRank = SOURCE_RANK[labels[i].s] || 0;
      const newRank = SOURCE_RANK[source] || 0;
      if (newRank > oldRank) {
        labels[i].l = food ? 1 : 0;
        labels[i].s = source;
        labels[i].k = kwFood ? 1 : 0;
        labels[i].h = h;
        labels[i].m = 0;
        saveLabels();
      }
      return;
    }

    labels.push({ t: t, l: food ? 1 : 0, s: source, k: kwFood ? 1 : 0, h: h, m: 0 });
    if (labels.length > 400) labels = labels.slice(-400);
    saveLabels();

    if (kwFood && !food) handleFalsePositive(t, h);
  }

  function existingKeywords() {
    const set = new Set();
    [STRONG, MEDIUM, NEGATIVE].forEach(function (arr) {
      for (let i = 0; i < arr.length; i++) set.add(arr[i]);
    });
    const extra = (cfg.extraKeywords || []).concat(cfg.extraNegative || []);
    for (let i = 0; i < extra.length; i++) set.add(String(extra[i]));
    return set;
  }

  const STOPWORDS = [
    '视频', '合集', '挑战', '今天', '我们', '这个', '什么', '一个', '可以', '怎么',
    '为什么', '大家', '看看', '最后', '真的', '就是', '还是', '已经', '自己', '没有',
    '不是', '但是', '因为', '所以', '如果', '现在', '时候', '感觉', '觉得', '知道',
    '喜欢', '第一', '第二', '系列', '全程', '记录', '分享', '日常', '现场', '高清',
    '完整', '解说', '攻略', '版本', '官方', '最新', '作品', '内容', '我的', '他的',
    '你的', '一种', '这次', '一次', '居然', '竟然', '直接', '然后', '开始', '起来',
    '到底', '多少', '哪些', '哪里', '是谁', '这么', '那么', '几种', '两个', '三个', '几个', '推荐', '必看', '实测', '对比',
    '真的香', '真香', '太香了', '绝了', '离谱', '好吃到'
  ];

  // 把一条标题的 2–4 字 n-gram 计数累加进池子（同一标题内去重）
  function bumpCounts(title, positive) {
    const seen = new Set();
    for (let n = 2; n <= 4; n++) {
      for (let j = 0; j + n <= title.length; j++) {
        const w = title.slice(j, j + n);
        if (!/^[\u4e00-\u9fa5]+$/.test(w)) continue;
        if (seen.has(w)) continue;
        seen.add(w);

        const c = mineState.counts[w] || (mineState.counts[w] = { p: 0, n: 0 });
        if (positive) c.p++;
        else c.n++;
      }
    }
  }

  const MINE_PROMPT = [
    '你是中文关键词挖掘器。输入是已标注的 B 站视频标题：1 = 美食，0 = 非美食。',
    '请找出最能区分两类、且高精度的中文词或短语（2-5 个字）。',
    '要求：',
    '- 只输出在“美食”标题中反复出现、在“非美食”标题中几乎不出现的词；',
    '- 排除泛词与结构词：视频、合集、挑战、生活、今天、我们、这个、什么、教程、测评、分享、记录、日常等；',
    '- 不要输出下面已有关键词：{EXISTING}',
    '- 数量由你判断：只输出确有区分度、值得写进关键词表的词，不设固定上限；',
    '  没有合格的就返回空数组，不要为凑数而降低精度。',
    '只输出一个 JSON 对象，不要解释：{"add":["词1","词2"]}'
  ].join('\n');

  function llmMine(pos, neg) {
    const prompt = MINE_PROMPT.replace('{EXISTING}', Array.from(existingKeywords()).join('、'));
    const content = '美食标题：\n' + pos.join('\n') + '\n\n非美食标题：\n' + neg.join('\n');

    return chat([
      { role: 'system', content: prompt },
      { role: 'user', content: content }
    ], 120000).then(function (text) {
      const m = String(text || '').match(/\{[\s\S]*\}/);
      let obj = null;
      if (m) { try { obj = JSON.parse(m[0]); } catch (e) {} }
      const arr = obj && Array.isArray(obj.add) ? obj.add : [];
      return arr.map(function (x) { return String(x).trim(); }).filter(Boolean);
    });
  }

  let mining = false;

  function chunkList(arr, size) {
    const out = [];
    for (let i = 0; i < arr.length; i += size) out.push(arr.slice(i, i + size));
    return out;
  }

  async function learnIncremental(statusEl, applyEl, fullMode) {
    if (mining) return;

    // 增量：只处理未学标注；全量：把所有标注一次性交给大模型（候选数量由模型决定）。
    const pending = labels.filter(function (x) { return !x.m; });
    const fresh = fullMode ? labels.slice() : pending;
    const learned = labels.filter(function (x) { return x.m; }).length;

    const setStatus = function (msg) {
      if (statusEl) statusEl.textContent = msg;
      console.info('[BFF] 学习', msg);
    };

    if (!fresh.length) {
      setStatus(fullMode ? '没有标注可学习' : '没有新标注（已学习 ' + learned + ' / ' + labels.length + '）');
      return;
    }

    // FP 在 addLabel 时已即时处理；增量模式少于 3 条先攒着，全量模式随时可跑
    if (!fullMode && fresh.length < 3) {
      setStatus('新增 ' + fresh.length + ' 条，不足 3 条：反例已即时入白名单，新词攒够再批量学');
      return;
    }

    for (let i = 0; i < fresh.length; i++) fresh[i].m = 1;
    saveLabels();

    const pos = fresh.filter(function (x) { return x.l === 1; }).map(function (x) { return x.t; });
    const neg = fresh.filter(function (x) { return x.l === 0; }).map(function (x) { return x.t; });

    // 统计通道：只累加从未计过的标注，避免全量模式重复计数
    for (let i = 0; i < pending.length; i++) bumpCounts(pending[i].t, pending[i].l === 1);
    saveMineState();

    const useLLM = llm.enabled && llm.apiKey && llm.model;
    mining = true;

    try {
      if (useLLM && pos.length) {
        if (fullMode) {
          // 全量：全部标注一次提交，不再分批
          setStatus('大模型分析中…（全部 ' + fresh.length + ' 条，一次提交）');

          let words = null;
          let lastErr = null;
          for (let attempt = 0; attempt < 2 && words === null; attempt++) {
            try {
              words = await llmMine(pos, neg);
            } catch (e) {
              lastErr = e;
              console.warn('[BFF] 全量挖词失败（第 ' + (attempt + 1) + ' 次）', e);
            }
          }

          if (words === null) {
            setStatus('全量学习失败：' + String((lastErr && lastErr.message) || lastErr));
            return;
          }

          for (let k = 0; k < words.length; k++) {
            const w = words[k];
            if (!w) continue;
            mineState.cand[w] = (mineState.cand[w] || 0) + 1;
          }
          saveMineState();
        } else {
          // 增量：按 20 正 + 10 负一批，串行跑完所有未学样本
          const posChunks = chunkList(pos, 20);
          const negChunks = chunkList(neg, 10);
          const total = Math.max(posChunks.length, negChunks.length);

          for (let i = 0; i < total; i++) {
            setStatus('大模型分析中… ' + (i + 1) + '/' + total + ' 批（新增 ' + fresh.length + ' 条）');
            try {
              const words = await llmMine(posChunks[i] || [], negChunks[i] || []);
              for (let k = 0; k < words.length; k++) {
                const w = words[k];
                if (!w) continue;
                mineState.cand[w] = (mineState.cand[w] || 0) + 1;
              }
            } catch (e) {
              console.warn('[BFF] 第 ' + (i + 1) + ' 批挖词失败，跳过', e);
            }
          }
          saveMineState();
        }
      }

      const existing = existingKeywords();
      const out = [];

      // 例外词（否定）：FP 里反复出现的上下文片段，≥2 次才采纳
      Object.keys(mineState.exBg || {}).forEach(function (w) {
        if (mineState.exBg[w] < 2) return;
        if (w.length < 2 || w.length > 4) return;
        if (existing.has(w) || STOPWORDS.indexOf(w) !== -1) return;
        out.push({ w: w, score: 300 + mineState.exBg[w], neg: true });
      });

      // 统计通道：出现 ≥2 次且从未在非美食标题出现
      Object.keys(mineState.counts).forEach(function (w) {
        if (w.length < 2 || w.length > 4) return;
        const c = mineState.counts[w];
        if (c.p < 2 || c.n > 0) return;
        if (existing.has(w) || STOPWORDS.indexOf(w) !== -1) return;
        out.push({ w: w, score: c.p * (w.length - 1), neg: false });
      });

      // 大模型通道：要求 ≥2 次证据（两个批次，或文本里出现在 ≥2 条标题）
      Object.keys(mineState.cand).forEach(function (w) {
        if (w.length < 2 || w.length > 6) return;
        if (existing.has(w) || STOPWORDS.indexOf(w) !== -1) return;

        const c = mineState.counts[w];
        const support = Math.max(mineState.cand[w] || 0, c ? c.p : 0);
        if (support < 2) return;

        out.push({ w: w, score: 100 + support, neg: false });
      });

      out.sort(function (a, b) { return b.score - a.score; });

      const seen = [];
      out.forEach(function (x) {
        if (!seen.some(function (y) { return y.w === x.w; })) seen.push(x);
      });

      const wordsOnly = seen.map(function (x) { return x.w; });

      // 子串去重：有「钵钵鸡」就不要「钵钵」「钵鸡」
      const compact = seen.filter(function (x) {
        return !wordsOnly.some(function (y) {
          return y !== x.w && y.length > x.w.length && y.indexOf(x.w) !== -1;
        });
      });

      const nowLearned = labels.filter(function (x) { return x.m; }).length;

      if (!compact.length) {
        setStatus('本轮没有新候选（累计已学 ' + nowLearned + ' 条）');
        return;
      }

      const posWords = compact.filter(function (x) { return !x.neg; }).map(function (x) { return x.w; });
      const negWords = compact.filter(function (x) { return x.neg; }).map(function (x) { return x.w; });

      let label = '';
      if (posWords.length) label += '新词：' + posWords.join('、');
      if (negWords.length) label += (label ? '；' : '') + '例外：' + negWords.join('、');
      setStatus(label + '（累计已学 ' + nowLearned + ' 条）');

      if (applyEl) {
        applyEl.style.display = 'block';
        applyEl.onclick = function () {
          if (posWords.length) cfg.extraKeywords = cfg.extraKeywords.concat(posWords);
          if (negWords.length) cfg.extraNegative = (cfg.extraNegative || []).concat(negWords);
          saveCfg();

          for (let i = 0; i < compact.length; i++) {
            delete mineState.cand[compact[i].w];
            delete mineState.exBg[compact[i].w];
          }
          saveMineState();

          setStatus('已应用：' + compact.map(function (x) { return x.w; }).join('、'));
          applyEl.style.display = 'none';
          scheduleSweep(0);
        };
      }
    } finally {
      mining = false;
    }
  }

  /* ============================ 第一层：fetch ============================ */

  // 渲染前删除是不可逆的：删错了就没有 DOM 卡片可以再纠正。
  // 所以这一层只删"决定性证据"（大模型/分区/高分），模糊命中放行，
  // 交给 DOM 清扫查 tid 后再决定 —— 宁可闪一下，不要误删。
  const KW_DROP_SCORE = 6;

  function rewrite(json, res) {
    const data = json && json.data;
    const items = data && data.item;
    if (!Array.isArray(items)) return res;

    const kept = [];
    let dropped = 0;

    for (let i = 0; i < items.length; i++) {
      const item = items[i];

      if (!item || item.goto !== 'av' || !item.bvid) {
        kept.push(item);
        continue;
      }

      const bvid = item.bvid;
      const verdict = classify(item);
      const tid = tidCache[bvid];
      const tidKnown = tid !== undefined;
      const llmFood = llmVerdictOf(bvid);

      const isFood = llmFood !== undefined
        ? llmFood
        : (tidKnown ? !!FOOD_TIDS[tid] : verdict.food);

      if (!isFood) {
        kept.push(item);
        continue;
      }

      const decisive = llmFood === true || (tidKnown && !!FOOD_TIDS[tid]) || verdict.score >= KW_DROP_SCORE;
      if (!decisive) {
        kept.push(item);
        continue;
      }

      dropped++;
      if (noteMatch(item)) {
        saveState();
        renderBadge();
      }
      logDecision(item, verdict, 'hide-fetch');

      // 隐藏即反馈：这里删除的条目都是决定性证据，直接进队列
      enqueueDislike(item, verdict);
    }

    if (!dropped) return res;

    data.item = kept;

    const headers = new Headers();
    const ct = res.headers.get('content-type');
    if (ct) headers.set('content-type', ct);

    return new Response(JSON.stringify(json), {
      status: res.status,
      statusText: res.statusText,
      headers: headers
    });
  }

  const origFetch = window.fetch;
  if (typeof origFetch === 'function') {
    window.fetch = function (input, init) {
      const url = typeof input === 'string' ? input : (input && input.url) || '';
      const promise = origFetch.apply(this, arguments);
      if (url.indexOf('/x/web-interface/wbi/index/top/feed/rcmd') === -1) return promise;

      return promise.then(function (res) {
        if (!res || !res.ok) return res;
        return res.clone().text().then(
          function (text) {
            let json;
            try { json = JSON.parse(text); } catch (e) { return res; }
            try { return rewrite(json, res); } catch (e) { console.warn('[BFF] 改写失败', e); return res; }
          },
          function () { return res; }
        );
      });
    };
  }

  /* ============================ 第二层：__pinia 元数据 ============================ */

  let piniaMap = null;
  let piniaAt = 0;

  function buildPiniaMap() {
    const root = window.__pinia;
    if (!root || typeof root !== 'object') return null;

    const map = new Map();
    const walked = new WeakSet();

    (function walk(node, depth) {
      if (!node || typeof node !== 'object' || depth > 9) return;
      if (walked.has(node)) return;
      walked.add(node);

      if (Array.isArray(node)) {
        const n = Math.min(node.length, 400);
        for (let i = 0; i < n; i++) walk(node[i], depth + 1);
        return;
      }

      if (typeof node.bvid === 'string' && node.bvid.indexOf('BV') === 0 && node.id) {
        map.set(node.bvid, {
          id: node.id,
          bvid: node.bvid,
          title: node.title,
          owner: node.owner,
          track_id: node.track_id,
          is_followed: node.is_followed,
          goto: node.goto
        });
      }

      for (const k in node) {
        if (Object.prototype.hasOwnProperty.call(node, k)) walk(node[k], depth + 1);
      }
    })(root, 0);

    return map;
  }

  function lookupMeta(bvid) {
    const now = Date.now();
    if (!piniaMap || now - piniaAt > 5000) {
      piniaMap = buildPiniaMap();
      piniaAt = now;
    }
    return piniaMap ? piniaMap.get(bvid) : null;
  }

  /* ============================ 第三层：DOM 清扫 ============================ */

  function bvidOf(card) {
    const a = card.querySelector('a[href*="/video/"]');
    if (!a) return '';
    const m = (a.getAttribute('href') || '').match(/BV[0-9A-Za-z]+/);
    return m ? m[0] : '';
  }

  function setHidden(card, on) {
    if (on) {
      card.setAttribute('data-bff', '1');
      card.style.setProperty('display', 'none', 'important');
    } else {
      card.removeAttribute('data-bff');
      card.removeAttribute('data-bff-src');
      card.style.removeProperty('display');
    }
  }

  function clearAllHidden() {
    const marked = document.querySelectorAll('.bili-video-card[data-bff="1"]');
    for (let i = 0; i < marked.length; i++) setHidden(marked[i], false);
  }

  // 注意：B 站会复用卡片 DOM 节点（虚拟列表），节点和视频不是稳定绑定。
  // 所以不能"检查过就跳过"，必须每轮按当前 bvid 重新判定，并只撤销自己加的标记。
  function evaluateCard(card) {
    const bvid = bvidOf(card);
    if (!bvid) return;

    const titleEl = card.querySelector('.bili-video-card__info--tit');
    const ownerEl = card.querySelector('.bili-video-card__info--owner');
    const domTitle = titleEl ? String(titleEl.textContent || '').trim() : '';
    const domUp = ownerEl ? String(ownerEl.textContent || '').trim() : '';

    const meta = lookupMeta(bvid);
    const item = meta || { bvid: bvid, title: domTitle, owner: { name: domUp } };
    if (!item.title) item.title = domTitle;
    if (!item.owner) item.owner = { name: domUp };

    const verdict = classify(item);
    const tid = tidCache[bvid];
    const tidKnown = tid !== undefined;
    const llmFood = llmVerdictOf(bvid);           // undefined | true | false

    // 每个"确认过"的判定都留作学习样本（按标题去重）
    if (llmFood !== undefined) addLabel(item.title, llmFood, 'llm', verdict.food, verdict.hits);
    else if (tidKnown) addLabel(item.title, !!FOOD_TIDS[tid], 'tid', verdict.food, verdict.hits);

    // 优先级：大模型判定 > 分区 > 关键词
    let isFood;
    if (llmFood !== undefined) isFood = llmFood;
    else if (tidKnown) isFood = !!FOOD_TIDS[tid];
    else isFood = verdict.food;

    const src = llmFood !== undefined ? 'llm' : (tidKnown ? 'tid' : 'kw');
    const marked = card.getAttribute('data-bff') === '1';

    if (cfg.hide && isFood) {
      if (!marked || card.getAttribute('data-bff-src') !== src) {
        setHidden(card, true);
        card.setAttribute('data-bff-src', src);

        if (noteMatch(item)) {
          saveState();
          renderBadge();
        }
        logDecision(item, verdict, 'hide-' + (src === 'kw' ? 'dom' : src));
      }
    } else if (marked) {
      // 大模型/分区证明不是美食，或节点被复用成了别的视频 → 还原
      setHidden(card, false);
      logDecision(item, verdict, 'unhide-' + src);
    }

    // 反馈严格跟随过滤：只要是美食（isFood），就进入反馈队列。
    // 不再用"分区/大模型确认"作为前置条件——那会让分数不高的条目被隐藏却不反馈。
    if (isFood) enqueueDislike(item, verdict);

    // 分区未知时补一次查询，回来后重新判定
    if (cfg.strict && cfg.hide && !tidKnown) {
      if (card.getAttribute('data-bff-tidq') !== bvid) {
        card.setAttribute('data-bff-tidq', bvid);
        wantTid(bvid, function () {
          if (bvidOf(card) === bvid) evaluateCard(card);
        });
      }
    }

    // 大模型未判定过则入队，回来后重新判定
    if (llm.enabled && llmFood === undefined) {
      if (card.getAttribute('data-bff-llmq') !== bvid) {
        card.setAttribute('data-bff-llmq', bvid);
        wantLLM(item, function () {
          if (bvidOf(card) === bvid) evaluateCard(card);
        });
      }
    }
  }

  function sweepDOM() {
    if (!isHome()) return;
    const cards = document.querySelectorAll('.bili-video-card');
    for (let i = 0; i < cards.length; i++) {
      try { evaluateCard(cards[i]); } catch (e) {}
    }
  }

  let sweepTimer = null;
  function scheduleSweep(delay) {
    if (sweepTimer) return;
    sweepTimer = setTimeout(function () {
      sweepTimer = null;
      try { sweepDOM(); } catch (e) { console.warn('[BFF] 清扫失败', e); }
    }, delay || 120);
  }

  function startObserver() {
    if (!document.documentElement) return;
    const obs = new MutationObserver(function () { scheduleSweep(120); });
    // characterData 必开：Vue 复用节点时常常只改文本，不触发 childList
    obs.observe(document.documentElement, { childList: true, subtree: true, characterData: true });
  }

  /* ============================ 悬浮面板 ============================ */

  let badge = null;
  let panel = null;
  let panelInfo = null;

  function style(el, obj) {
    for (const k in obj) if (Object.prototype.hasOwnProperty.call(obj, k)) el.style[k] = obj[k];
  }

  function isHome() {
    return location.pathname === '/' || location.pathname === '/index.html';
  }

  function statsText() {
    const mode = cfg.dislike === 'on' ? '开启' : (cfg.dislike === 'dry' ? '仅记录' : '关闭');
    let s = '今日命中 ' + state.matched + ' · 反馈 ' + state.disliked + '（' + mode + '）';

    if (cfg.dislike === 'on') {
      if (dislikeStats.skippedLogin) s += ' · 未登录跳过 ' + dislikeStats.skippedLogin;
      if (dislikeStats.skippedCap) s += ' · 超上限 ' + dislikeStats.skippedCap;
      if (dislikeStats.failed) s += ' · 失败 ' + dislikeStats.failed;
    }

    s += ' · AI ' + state.llmCount + ' · 累计 ' + state.total;
    return s;
  }

  function renderBadge() {
    if (!cfg.showBadge || !isHome() || !document.body) return;

    if (!badge) {
      badge = document.createElement('div');
      badge.id = 'bff-badge';
      style(badge, {
        position: 'fixed', left: '12px', bottom: '12px', zIndex: '2147483000',
        padding: '6px 10px', borderRadius: '8px', background: 'rgba(0,0,0,.72)',
        color: '#fff', font: '12px/1.4 -apple-system,Segoe UI,Microsoft YaHei,sans-serif',
        cursor: 'pointer', userSelect: 'none', boxShadow: '0 2px 8px rgba(0,0,0,.25)'
      });
      badge.addEventListener('click', togglePanel);
      document.body.appendChild(badge);
    }

    badge.textContent = '🍜 已过滤 ' + state.total +
      (cfg.dislike === 'on' ? ' · 已反馈 ' + state.disliked : '') +
      (cfg.dislike === 'dry' ? ' · 仅记录' : '') +
      (llm.enabled ? ' · AI' : '');

    if (panelInfo && document.body.contains(panelInfo)) panelInfo.textContent = statsText();
  }

  function row(label, input) {
    const wrap = document.createElement('label');
    style(wrap, { display: 'flex', alignItems: 'center', gap: '8px', padding: '6px 0', cursor: 'pointer' });
    const span = document.createElement('span');
    span.textContent = label;
    wrap.appendChild(input);
    wrap.appendChild(span);
    return wrap;
  }

  function textInput(value, placeholder, type) {
    const el = document.createElement('input');
    el.type = type || 'text';
    el.value = value || '';
    el.placeholder = placeholder || '';
    style(el, {
      width: '100%', boxSizing: 'border-box', padding: '4px 6px', marginTop: '4px',
      background: '#2b2d31', color: '#fff', border: '1px solid #444', borderRadius: '4px',
      font: '12px/1.4 -apple-system,Segoe UI,Microsoft YaHei,sans-serif'
    });
    return el;
  }

  function divider(label) {
    const d = document.createElement('div');
    d.textContent = label;
    style(d, {
      margin: '10px 0 2px', paddingTop: '8px', borderTop: '1px solid #333',
      color: '#8b8f96', fontSize: '11px'
    });
    return d;
  }

  function note(text) {
    const d = document.createElement('div');
    d.textContent = text;
    style(d, { marginTop: '6px', color: '#777', fontSize: '11px' });
    return d;
  }

  function togglePanel() {
    if (panel && document.body.contains(panel)) {
      panel.remove();
      panel = null;
      panelInfo = null;
      return;
    }

    panel = document.createElement('div');
    style(panel, {
      position: 'fixed', left: '12px', bottom: '52px', zIndex: '2147483001',
      width: '300px', maxHeight: '74vh', overflowY: 'auto', padding: '12px', borderRadius: '10px',
      background: 'rgba(24,25,28,.97)', color: '#fff',
      font: '12px/1.5 -apple-system,Segoe UI,Microsoft YaHei,sans-serif',
      boxShadow: '0 6px 24px rgba(0,0,0,.35)'
    });

    const title = document.createElement('div');
    title.textContent = 'B站美食过滤器';
    style(title, { fontWeight: '600', marginBottom: '6px' });
    panel.appendChild(title);

    const hideBox = document.createElement('input');
    hideBox.type = 'checkbox';
    hideBox.checked = !!cfg.hide;
    hideBox.addEventListener('change', function () {
      cfg.hide = hideBox.checked;
      saveCfg();
      if (!cfg.hide) clearAllHidden();
      else scheduleSweep(0);
    });
    panel.appendChild(row('隐藏美食卡片', hideBox));

    const strictBox = document.createElement('input');
    strictBox.type = 'checkbox';
    strictBox.checked = !!cfg.strict;
    strictBox.addEventListener('change', function () {
      cfg.strict = strictBox.checked;
      saveCfg();
      scheduleSweep(0);
    });
    panel.appendChild(row('分区校验（更准，多请求）', strictBox));

    const mode = document.createElement('select');
    [['off', '关闭'], ['dry', '仅记录（不发送）'], ['on', '开启']].forEach(function (pair) {
      const o = document.createElement('option');
      o.value = pair[0];
      o.textContent = pair[1];
      if (cfg.dislike === pair[0]) o.selected = true;
      mode.appendChild(o);
    });
    style(mode, { background: '#2b2d31', color: '#fff', border: '1px solid #444', borderRadius: '4px', padding: '2px 4px' });
    mode.addEventListener('change', function () {
      cfg.dislike = mode.value;
      saveCfg();
      renderBadge();
      scheduleSweep(0);   // 已隐藏的卡片也要补发反馈
    });
    panel.appendChild(row('自动"不感兴趣"', mode));

    /* ---------- 大模型 ---------- */

    panel.appendChild(divider('大模型判定（可选）'));

    const llmBox = document.createElement('input');
    llmBox.type = 'checkbox';
    llmBox.checked = !!llm.enabled;
    llmBox.addEventListener('change', function () {
      llm.enabled = llmBox.checked;
      saveLLM();
      renderBadge();
      scheduleSweep(0);
    });
    panel.appendChild(row('启用大模型判定', llmBox));

    const urlInput = textInput(llm.baseUrl, 'https://api.deepseek.com/v1');
    urlInput.addEventListener('change', function () {
      llm.baseUrl = urlInput.value.trim();
      saveLLM();
    });
    panel.appendChild(urlInput);

    const keyInput = textInput(llm.apiKey, 'API Key（只存本机）', 'password');
    keyInput.addEventListener('change', function () {
      llm.apiKey = keyInput.value.trim();
      saveLLM();
    });
    panel.appendChild(keyInput);

    const btnRow = document.createElement('div');
    style(btnRow, { display: 'flex', gap: '6px', marginTop: '6px' });

    const fetchBtn = document.createElement('button');
    fetchBtn.textContent = '获取模型';
    style(fetchBtn, { flex: '1', padding: '5px', borderRadius: '6px', border: '1px solid #444', background: '#2b2d31', color: '#ddd', cursor: 'pointer' });

    const testBtn = document.createElement('button');
    testBtn.textContent = '测试判定';
    style(testBtn, { flex: '1', padding: '5px', borderRadius: '6px', border: '1px solid #444', background: '#2b2d31', color: '#ddd', cursor: 'pointer' });

    btnRow.appendChild(fetchBtn);
    btnRow.appendChild(testBtn);
    panel.appendChild(btnRow);

    const modelSel = document.createElement('select');
    style(modelSel, { width: '100%', marginTop: '6px', background: '#2b2d31', color: '#fff', border: '1px solid #444', borderRadius: '4px', padding: '3px 4px' });

    function fillModels(ids) {
      modelSel.textContent = '';
      const blank = document.createElement('option');
      blank.value = '';
      blank.textContent = ids.length ? '（选择模型）' : '（先获取模型）';
      modelSel.appendChild(blank);
      for (let i = 0; i < ids.length; i++) {
        const o = document.createElement('option');
        o.value = ids[i];
        o.textContent = ids[i];
        if (llm.model === ids[i]) o.selected = true;
        modelSel.appendChild(o);
      }
    }
    fillModels(llm.model ? [llm.model] : []);
    modelSel.addEventListener('change', function () {
      llm.model = modelSel.value;
      saveLLM();
      renderBadge();
      scheduleSweep(0);
    });
    panel.appendChild(modelSel);

    const status = document.createElement('div');
    style(status, { marginTop: '6px', color: '#9aa0a6', fontSize: '11px', minHeight: '16px' });
    status.textContent = '已判定 ' + Object.keys(llmCache).length + ' 条';
    panel.appendChild(status);

    fetchBtn.addEventListener('click', function () {
      if (!llm.apiKey) { status.textContent = '先填 API Key'; return; }
      status.textContent = '获取中…';
      fetch(apiBase() + '/models', { headers: { 'Authorization': 'Bearer ' + llm.apiKey } })
        .then(function (r) {
          return r.text().then(function (t) {
            if (!r.ok) throw new Error('HTTP ' + r.status + ' ' + t.slice(0, 100));
            return JSON.parse(t);
          });
        })
        .then(function (j) {
          const arr = Array.isArray(j.data) ? j.data : (Array.isArray(j.models) ? j.models : []);
          const ids = arr.map(function (x) { return x.id || x.name || x.model; }).filter(Boolean);
          if (!ids.length) throw new Error('返回里没有模型列表');
          fillModels(ids);
          status.textContent = '共 ' + ids.length + ' 个模型';
        })
        .catch(function (e) {
          status.textContent = '获取失败：' + String(e.message || e).slice(0, 80);
        });
    });

    testBtn.addEventListener('click', function () {
      if (!llm.apiKey || !llm.model) { status.textContent = '先填 Key 并选模型'; return; }
      status.textContent = '测试中…';
      callLLM([
        { bvid: '__t1', title: '山姆新品全部买一遍，这个烤鸡真香', up: '' },
        { bvid: '__t2', title: '三角洲最阴打法！打赢我没奖励', up: '' }
      ]).then(function (map) {
        status.textContent = '烤鸡=' + (map.__t1 ? '美食' : '非美食') +
          ' / 三角洲=' + (map.__t2 ? '美食(错)' : '非美食(对)');
      }).catch(function (e) {
        status.textContent = '测试失败：' + String(e.message || e).slice(0, 80);
      });
    });

    panel.appendChild(note('Key 只保存在本机 localStorage；若提示 Failed to fetch，通常是该服务不允许跨域。'));

    /* ---------- 统计 ---------- */

    panel.appendChild(divider('统计'));

    const info = document.createElement('div');
    info.style.color = '#aaa';
    info.textContent = statsText();
    panelInfo = info;
    panel.appendChild(info);

    panel.appendChild(note('建议先用"仅记录"跑两天，确认误判可接受再开启负反馈。'));

    const bfBtn = document.createElement('button');
    bfBtn.textContent = '补发历史（仅美食区，不限条数）';
    style(bfBtn, {
      marginTop: '10px', width: '100%', padding: '6px', borderRadius: '6px',
      border: '1px solid #444', background: '#2b2d31', color: '#ddd', cursor: 'pointer'
    });
    panel.appendChild(bfBtn);

    const bfStatus = document.createElement('div');
    style(bfStatus, { marginTop: '4px', color: '#9aa0a6', fontSize: '11px' });
    panel.appendChild(bfStatus);

    bfBtn.addEventListener('click', function () { backfill(bfStatus); });

    panel.appendChild(note('补发用 bvid 反查 aid/分区，track_id 传空；只对确认在美食区的历史记录发送。'));

    /* ---------- 关键词学习 ---------- */

    panel.appendChild(divider('关键词学习'));

    const mineBtn = document.createElement('button');
    mineBtn.textContent = '增量学习（新标注 ' + labels.filter(function (x) { return !x.m; }).length + ' 条）';
    style(mineBtn, {
      width: '100%', padding: '6px', borderRadius: '6px',
      border: '1px solid #444', background: '#2b2d31', color: '#ddd', cursor: 'pointer'
    });
    panel.appendChild(mineBtn);

    const fullBtn = document.createElement('button');
    fullBtn.textContent = '全量学习（全部 ' + labels.length + ' 条 · 一次提交）';
    style(fullBtn, {
      marginTop: '6px', width: '100%', padding: '6px', borderRadius: '6px',
      border: '1px solid #665c33', background: '#2a2718', color: '#e6d79a', cursor: 'pointer'
    });
    panel.appendChild(fullBtn);

    const mineStatus = document.createElement('div');
    style(mineStatus, { marginTop: '4px', color: '#9aa0a6', fontSize: '11px', lineHeight: '1.5' });
    panel.appendChild(mineStatus);

    const applyBtn = document.createElement('button');
    applyBtn.textContent = '应用候选关键词';
    style(applyBtn, {
      display: 'none', marginTop: '6px', width: '100%', padding: '6px', borderRadius: '6px',
      border: '1px solid #4a7', background: '#1d3329', color: '#9becc9', cursor: 'pointer'
    });
    panel.appendChild(applyBtn);

    mineBtn.addEventListener('click', function () {
      mineBtn.textContent = '增量学习（新标注 ' + labels.filter(function (x) { return !x.m; }).length + ' 条）';
      learnIncremental(mineStatus, applyBtn);
    });

    fullBtn.addEventListener('click', function () {
      fullBtn.textContent = '全量学习（全部 ' + labels.length + ' 条 · 一次提交）';
      learnIncremental(mineStatus, applyBtn, true);
    });

    const clear = document.createElement('button');
    clear.textContent = '清空统计 / 缓存';
    style(clear, {
      marginTop: '10px', width: '100%', padding: '6px', borderRadius: '6px',
      border: '1px solid #444', background: '#2b2d31', color: '#ddd', cursor: 'pointer'
    });
    clear.addEventListener('click', function () {
      state.matched = 0;
      state.total = 0;
      state.disliked = 0;
      state.llmCount = 0;
      seen.clear();
      counted.clear();
      llmCache = {};
      labels = [];
      mineState = { counts: {}, cand: {}, kwFp: {}, exBg: {} };
      saveState();
      saveLLMCache();
      saveLabels();
      saveMineState();
      renderBadge();
      info.textContent = '已清空';
    });
    panel.appendChild(clear);

    document.body.appendChild(panel);
  }

  /* ============================ 启动 ============================ */

  startObserver();

  if (document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', function () {
      renderBadge();
      scheduleSweep(50);
    });
  } else {
    renderBadge();
    scheduleSweep(50);
  }

  // 首屏 SSR 卡片可能分批挂载，前 10 秒每秒扫一次
  let sweeps = 0;
  const warmup = setInterval(function () {
    scheduleSweep(30);
    if (++sweeps >= 10) clearInterval(warmup);
  }, 1000);

  // 常驻低频清扫：处理"节点复用但文本原地改写"这类 MutationObserver 抓不到的变化
  setInterval(function () {
    if (isHome()) scheduleSweep(0);
  }, 2500);

  window.addEventListener('popstate', function () {
    piniaMap = null;
    setTimeout(function () { renderBadge(); scheduleSweep(100); }, 300);
  });

  // 后台定期补齐历史缺口：把"已过滤但还没反馈"的条目排队补发。
  // 不限条数，按 2–4 秒/条慢慢发；backfill 自身有互斥，重复触发不会并行。
  const runAutoBackfill = function () {
    if (cfg.dislike !== 'on') return;
    if (backfilling) return;
    if (counted.size <= seen.size) return;

    console.info('[BFF] 自动补发：' + (counted.size - seen.size) + ' 条待反馈');
    backfill(null);
  };

  setTimeout(runAutoBackfill, 8000);        // 打开首页 8 秒后先补一次
  setInterval(runAutoBackfill, 120000);     // 之后每 2 分钟检查一次

  /* ============================ 调试接口 ============================ */

  window.__bff = {
    config: cfg,
    llm: llm,
    state: state,
    log: decisionLog,
    test: function (text) { return classify({ title: String(text || ''), owner: { name: '' } }); },
    tid: function (bvid) { return tidCache[bvid]; },
    llmCache: llmCache,
    llmStats: llmStats,
    dislikeStats: dislikeStats,
    backfill: function (el) { backfill(el || null); },
    labels: function () { return labels; },
    mine: function () { learnIncremental(null, null); },
    mineFull: function () { learnIncremental(null, null, true); },
    label: function (t, food, source, kw, hits) { addLabel(t, food, source, kw, hits); },
    mineState: function () { return mineState; },
    login: function () { return ensureLogin(); },
    set: function (k, v) { cfg[k] = v; saveCfg(); renderBadge(); return cfg; },
    sweep: function () { sweepDOM(); return state; }
  };

  console.info('[BFF] 已加载：hide=' + cfg.hide + ', dislike=' + cfg.dislike +
    (FORCE_ALL ? '（调试：强制全匹配）' : ''));
})();