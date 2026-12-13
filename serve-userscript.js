// 极简静态服务：把 userscript 以 .user.js 暴露给本机浏览器，触发 Tampermonkey 安装页。
// 运行：node serve-userscript.js
const http = require('http');
const fs = require('fs');
const path = require('path');

const PORT = 8788;
const FILES = {
  '/bilibili-food-filter.user.js': path.join(__dirname, 'bilibili-food-filter.user.js'),
  '/archive/bilibili-food-filter-1.4.2.user.js': path.join(__dirname, 'archive', 'bilibili-food-filter-1.4.2.user.js')
};

http.createServer((req, res) => {
  const file = FILES[req.url.split('?')[0]];
  if (!file) {
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('not found');
    return;
  }
  fs.readFile(file, (err, buf) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(String(err));
      return;
    }
    res.writeHead(200, {
      'Content-Type': 'text/javascript; charset=utf-8',
      'Cache-Control': 'no-store',
      'Content-Length': buf.length
    });
    res.end(buf);
  });
}).listen(PORT, '127.0.0.1', () => {
  console.log('userscript served at http://127.0.0.1:' + PORT + '/bilibili-food-filter.user.js');
});