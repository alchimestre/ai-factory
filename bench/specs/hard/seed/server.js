const { createServer } = require('node:http');
const { readdirSync, existsSync } = require('node:fs');
const { join } = require('node:path');

const handlers = readdirSync(__dirname, { withFileTypes: true })
  .filter((entry) => entry.isDirectory() && existsSync(join(__dirname, entry.name, 'index.js')))
  .map((entry) => require(join(__dirname, entry.name, 'index.js')).handle);

createServer((request, response) => {
  if (handlers.some((handle) => handle(request, response))) return;
  response.writeHead(404, { 'Content-Type': 'application/json' }).end('{"error":"not found"}');
}).listen(process.env.PORT);
