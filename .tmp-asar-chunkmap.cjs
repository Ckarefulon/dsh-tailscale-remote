const fs = require('fs');
const asarPath = 'C:\\Users\\Vxiao\\AppData\\Local\\Programs\\DeepSeek Harness\\resources\\app.asar';
const fd = fs.openSync(asarPath, 'r');
const head = Buffer.alloc(16); fs.readSync(fd, head, 0, 16, 0);
const headerSize = head.readUInt32LE(12); const headerBuf = Buffer.alloc(headerSize); fs.readSync(fd, headerBuf, 0, headerSize, 16);
const header = JSON.parse(headerBuf.toString('utf8')); const base = 8 + head.readUInt32LE(4);
const ds = header.files.dsh.files.node_modules.files['@deepseek-ai'].files;
function readFile(pkg, rel) { let n = ds[pkg]; for (const s of rel.split('/')) n = n.files[s]; const b = Buffer.alloc(n.size); fs.readSync(fd, b, 0, n.size, base + Number(n.offset)); return b.toString('utf8'); }
const t = readFile('dsh-client-modules', 'lib/index.js');
const at = t.indexOf('function chunkMapReference');
console.log(t.slice(at, at + 300));