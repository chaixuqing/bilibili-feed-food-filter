// 从当前 1.4.3 精确回滚 2026-12-14 的改动，生成 1.4.2 存档。
const fs = require('fs');
const path = require('path');

const src = path.join(__dirname, 'bilibili-food-filter.user.js');
const outDir = path.join(__dirname, 'archive');
const out = path.join(outDir, 'bilibili-food-filter-1.4.2.user.js');

let s = fs.readFileSync(src, 'utf8');
const crlf = s.indexOf('\r\n') !== -1;
if (crlf) s = s.replace(/\r\n/g, '\n');

function rep(from, to) {
  const n = s.split(from).length - 1;
  if (n !== 1) throw new Error('expected 1 match, got ' + n + ': ' + from.slice(0, 80));
  s = s.replace(from, to);
}

rep('// @version      1.4.3', '// @version      1.4.2');

rep(`    '- 不要输出下面已有关键词：{EXISTING}',
    '- 数量由你判断：只输出确有区分度、值得写进关键词表的词，不设固定上限；',
    '  没有合格的就返回空数组，不要为凑数而降低精度。',`,
`    '- 不要输出下面已有关键词：{EXISTING}',
    '- 最多 8 个。',`);

rep(`      const compact = seen.filter(function (x) {
        return !wordsOnly.some(function (y) {
          return y !== x.w && y.length > x.w.length && y.indexOf(x.w) !== -1;
        });
      });`,
`      const compact = seen.filter(function (x) {
        return !wordsOnly.some(function (y) {
          return y !== x.w && y.length > x.w.length && y.indexOf(x.w) !== -1;
        });
      }).slice(0, 8);`);

rep(`  async function learnIncremental(statusEl, applyEl, fullMode) {
    if (mining) return;

    // 增量：只处理未学标注；全量：把所有标注一次性交给大模型（候选数量由模型决定）。
    const pending = labels.filter(function (x) { return !x.m; });
    const fresh = fullMode ? labels.slice() : pending;`,
`  async function learnIncremental(statusEl, applyEl) {
    if (mining) return;

    // 一次处理全部新标注，不再截断到 60 条
    const fresh = labels.filter(function (x) { return !x.m; });`);

rep(`    if (!fresh.length) {
      setStatus(fullMode ? '没有标注可学习' : '没有新标注（已学习 ' + learned + ' / ' + labels.length + '）');
      return;
    }

    // FP 在 addLabel 时已即时处理；增量模式少于 3 条先攒着，全量模式随时可跑
    if (!fullMode && fresh.length < 3) {`,
`    if (!fresh.length) {
      setStatus('没有新标注（已学习 ' + learned + ' / ' + labels.length + '）');
      return;
    }

    // FP 在 addLabel 时已即时处理；这里只批量学新词，少于 3 条先攒着
    if (fresh.length < 3) {`);

rep(`    // 统计通道：只累加从未计过的标注，避免全量模式重复计数
    for (let i = 0; i < pending.length; i++) bumpCounts(pending[i].t, pending[i].l === 1);`,
`    // 统计通道：全部样本一次累加（本地计算，成本可忽略）
    for (let i = 0; i < pos.length; i++) bumpCounts(pos[i], true);
    for (let i = 0; i < neg.length; i++) bumpCounts(neg[i], false);`);

rep(`    try {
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
      }`,
`    try {
      if (useLLM && pos.length) {
        // 大模型通道：按 20 正 + 10 负一批，串行跑完全部样本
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
      }`);

rep(`    panel.appendChild(mineBtn);

    const fullBtn = document.createElement('button');
    fullBtn.textContent = '全量学习（全部 ' + labels.length + ' 条 · 一次提交）';
    style(fullBtn, {
      marginTop: '6px', width: '100%', padding: '6px', borderRadius: '6px',
      border: '1px solid #665c33', background: '#2a2718', color: '#e6d79a', cursor: 'pointer'
    });
    panel.appendChild(fullBtn);`,
`    panel.appendChild(mineBtn);`);

rep(`    });

    fullBtn.addEventListener('click', function () {
      fullBtn.textContent = '全量学习（全部 ' + labels.length + ' 条 · 一次提交）';
      learnIncremental(mineStatus, applyBtn, true);
    });`,
`    });`);

rep(`    mine: function () { learnIncremental(null, null); },
    mineFull: function () { learnIncremental(null, null, true); },`,
`    mine: function () { learnIncremental(null, null); },`);

rep('    ], 120000).then(function (text) {', '    ], 60000).then(function (text) {');

fs.mkdirSync(outDir, { recursive: true });
const body = crlf ? s.replace(/\n/g, '\r\n') : s;
fs.writeFileSync(out, body, 'utf8');
console.log('wrote ' + out + ' (' + Buffer.byteLength(body) + ' bytes)');
console.log('checks:', {
  v142: s.includes('@version      1.4.2'),
  cap8: s.includes('- 最多 8 个。'),
  slice8: s.includes('.slice(0, 8);'),
  noFullMode: !s.includes('fullMode'),
  noFullBtn: !s.includes('fullBtn'),
  noMineFull: !s.includes('mineFull'),
  timeout60: s.includes('], 60000)')
});
