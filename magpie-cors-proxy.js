// 给不支持 CORS 的本地 OpenAI 兼容服务（如 magpie :3425）加一层 CORS 代理。
// 运行：node magpie-cors-proxy.js
// 脚本里把 API 地址填：http://127.0.0.1:8790/v1

const http = require('http');

const TARGET_HOST = '127.0.0.1';
const TARGET_PORT = 3425;
const PORT = 8790;

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET,POST,PUT,DELETE,OPTIONS',
    'Access-Control-Allow-Headers': 'authorization,content-type,x-requested-with',
    'Access-Control-Max-Age': '600',
    'Access-Control-Allow-Private-Network': 'true',
    'Vary': 'Origin'
  };
}

const server = http.createServer((req, res) => {
  const origin = req.headers.origin;

  if (req.method === 'OPTIONS') {
    res.writeHead(204, corsHeaders(origin));
    res.end();
    return;
  }

  const chunks = [];
  req.on('data', (c) => chunks.push(c));
  req.on('end', () => {
    const body = Buffer.concat(chunks);

    const headers = Object.assign({}, req.headers);
    delete headers.host;
    delete headers.origin;
    delete headers.referer;
    headers['content-length'] = body.length;

    const upstream = http.request({
      host: TARGET_HOST,
      port: TARGET_PORT,
      path: req.url,
      method: req.method,
      headers: headers
    }, (upRes) => {
      const outHeaders = Object.assign({}, upRes.headers, corsHeaders(origin));
      res.writeHead(upRes.statusCode || 502, outHeaders);
      upRes.pipe(res);
    });

    upstream.on('error', (e) => {
      res.writeHead(502, Object.assign({
        'Content-Type': 'application/json; charset=utf-8'
      }, corsHeaders(origin)));
      res.end(JSON.stringify({ error: 'upstream error: ' + String(e && e.message || e) }));
    });

    if (body.length) upstream.write(body);
    upstream.end();
  });
});

server.listen(PORT, '127.0.0.1', () => {
  console.log('magpie CORS proxy: http://127.0.0.1:' + PORT + ' -> http://' + TARGET_HOST + ':' + TARGET_PORT);
});