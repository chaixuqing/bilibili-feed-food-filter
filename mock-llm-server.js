// 本地 mock：模拟一个 OpenAI 兼容的大模型服务，用于验证油猴脚本的批量化判定链路。
// 运行：node mock-llm-server.js
// 脚本里把 API 地址填 http://127.0.0.1:8787/v1，Key 随便填，模型选 mock-food。

const http = require('http');

const PORT = 8787;
const FOOD = /美食|吃|烤|面|火锅|餐|饭|菜|奶茶|蛋糕|海鲜|探店|厨|零食|水果|烧烤|自助|卤|馋/;

const server = http.createServer((req, res) => {
  const cors = {
    'Access-Control-Allow-Origin': 'https://www.bilibili.com',
    'Access-Control-Allow-Headers': 'authorization,content-type',
    'Access-Control-Allow-Methods': 'GET,POST,OPTIONS',
    'Access-Control-Max-Age': '600'
  };

  if (req.method === 'OPTIONS') {
    res.writeHead(204, cors);
    res.end();
    return;
  }

  if (req.url.startsWith('/v1/models')) {
    res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
    res.end(JSON.stringify({ data: [{ id: 'mock-food' }, { id: 'mock-other' }] }));
    return;
  }

  if (req.url.startsWith('/v1/chat/completions') && req.method === 'POST') {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      let payload = {};
      try { payload = JSON.parse(body); } catch (e) {}

      const user = (payload.messages || [])
        .filter((m) => m.role === 'user')
        .map((m) => m.content)
        .join('\n');

      const lines = user.split('\n').filter((l) => /^\s*\d+\./.test(l));
      const food = [];
      for (const line of lines) {
        const m = line.match(/^\s*(\d+)\./);
        if (m && FOOD.test(line)) food.push(Number(m[1]));
      }

      const content = JSON.stringify({ food });
      res.writeHead(200, Object.assign({ 'Content-Type': 'application/json' }, cors));
      res.end(JSON.stringify({
        id: 'mock',
        choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
        usage: { prompt_tokens: user.length, completion_tokens: content.length }
      }));
      console.log('[mock] lines=' + lines.length + ' food=' + JSON.stringify(food));
    });
    return;
  }

  res.writeHead(404, cors);
  res.end('not found');
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('mock llm server listening on http://127.0.0.1:' + PORT);
});