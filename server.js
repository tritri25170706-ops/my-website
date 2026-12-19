'use strict';

// Local server for Image Batch Print.
// Serves the page on 127.0.0.1 only and sends complete image batches to a Windows
// printer through print-batch.ps1. No third-party packages are needed.

const http = require('http');
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn, spawnSync } = require('child_process');

const APP_ID = 'image-batch-print';
const ROOT = __dirname;
const HOST = '127.0.0.1';
const BASE_PORT = Number(process.env.IBP_PORT) || 4517;
const MAX_PORT_ATTEMPTS = 10;
const JOBS_ROOT = path.join(os.tmpdir(), 'image-batch-print-jobs');
const PS_CANDIDATE = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
const POWERSHELL = fs.existsSync(PS_CANDIDATE) ? PS_CANDIDATE : 'powershell.exe';
const PS_ARGS = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File'];
const MAX_IMAGES = 300;
const MAX_IMAGE_BYTES = 80 * 1024 * 1024;
const PRINT_TIMEOUT_MS = 5 * 60 * 1000;
const JOB_TTL_MS = 2 * 60 * 60 * 1000;
const OPEN_BROWSER = process.argv.includes('--open');

const ALLOWED_LAYOUTS = [1, 2, 4, 6, 9, 12];
const ALLOWED_MARGINS = [6, 10, 15];

const PUBLIC_FILES = {
  '/': ['index.html', 'text/html; charset=utf-8'],
  '/index.html': ['index.html', 'text/html; charset=utf-8'],
  '/styles.css': ['styles.css', 'text/css; charset=utf-8'],
  '/app.js': ['app.js', 'application/javascript; charset=utf-8'],
  '/favicon.ico': [null, null]
};

let actualPort = BASE_PORT;
const jobs = new Map();

function httpError(status, message) {
  const err = new Error(message);
  err.status = status;
  return err;
}

function removeDir(dir) {
  try { fs.rmSync(dir, { recursive: true, force: true }); } catch (err) { /* best effort */ }
}

function cleanName(name, fallback) {
  let value = typeof name === 'string' ? name : '';
  value = value.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!value) value = fallback;
  return value.slice(0, 200);
}

function sendJson(res, status, payload) {
  if (res.headersSent || res.writableEnded) return;
  const body = Buffer.from(JSON.stringify(payload), 'utf8');
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff'
  });
  res.end(body);
}

function readJsonBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooLarge = false;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) { tooLarge = true; return; }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (tooLarge) return reject(httpError(413, 'ข้อมูลที่ส่งมามีขนาดใหญ่เกินกำหนด'));
      if (!chunks.length) return resolve({});
      try {
        const parsed = JSON.parse(Buffer.concat(chunks).toString('utf8'));
        resolve(parsed && typeof parsed === 'object' ? parsed : {});
      } catch (err) {
        reject(httpError(400, 'รูปแบบข้อมูลที่ส่งมาไม่ถูกต้อง'));
      }
    });
    req.on('error', () => reject(httpError(400, 'อ่านข้อมูลที่ส่งมาไม่สำเร็จ')));
  });
}

function saveUpload(req, dest, limit) {
  return new Promise((resolve, reject) => {
    const out = fs.createWriteStream(dest);
    let size = 0;
    let settled = false;
    let tooLarge = false;

    const finish = (error, status, message) => {
      if (settled) return;
      settled = true;
      if (!out.writableEnded) out.destroy();
      if (error) {
        fs.rm(dest, { force: true }, () => reject(httpError(status || 500, message || 'อัปโหลดภาพไม่สำเร็จ')));
      } else {
        resolve(size);
      }
    };

    req.on('data', (chunk) => {
      if (tooLarge) return;
      size += chunk.length;
      if (size > limit) { tooLarge = true; return; }
      if (!out.write(chunk)) {
        req.pause();
        out.once('drain', () => req.resume());
      }
    });
    req.on('end', () => {
      if (tooLarge) return finish(new Error('too large'), 413, 'ไฟล์ภาพมีขนาดใหญ่เกิน 80 MB');
      out.end(() => finish(null));
    });
    req.on('aborted', () => finish(new Error('aborted'), 400, 'การอัปโหลดถูกยกเลิก'));
    req.on('error', (err) => finish(err, 400, 'อัปโหลดภาพไม่สำเร็จ'));
    out.on('error', (err) => finish(err, 500, 'บันทึกไฟล์ภาพลงดิสก์ไม่สำเร็จ'));
  });
}

function sniffExtension(head) {
  if (head.length >= 3 && head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) return '.jpg';
  if (head.length >= 8 && head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4e && head[3] === 0x47) return '.png';
  if (head.length >= 4 && head.toString('ascii', 0, 4) === 'GIF8') return '.gif';
  if (head.length >= 2 && head.toString('ascii', 0, 2) === 'BM') return '.bmp';
  if (head.length >= 4 && ((head[0] === 0x49 && head[1] === 0x49 && head[2] === 0x2a && head[3] === 0x00) ||
      (head[0] === 0x4d && head[1] === 0x4d && head[2] === 0x00 && head[3] === 0x2a))) return '.tif';
  return '.img';
}

function runPrinterInfo() {
  const fallback = { ok: false, defaultPrinter: '', printers: [], error: '' };
  return new Promise((resolve) => {
    let proc;
    try {
      proc = spawnSync(POWERSHELL, [...PS_ARGS, path.join(ROOT, 'printer-info.ps1')], {
        encoding: 'utf8', timeout: 20000, windowsHide: true, cwd: ROOT
      });
    } catch (err) {
      fallback.error = err.message;
      return resolve(fallback);
    }
    if (proc.error) {
      fallback.error = proc.error.message;
      return resolve(fallback);
    }
    const text = (proc.stdout || '').trim();
    if (!text) {
      fallback.error = (proc.stderr || 'ตรวจสอบรายชื่อเครื่องพิมพ์ไม่สำเร็จ').trim().slice(0, 300);
      return resolve(fallback);
    }
    try {
      const info = JSON.parse(text);
      const list = Array.isArray(info.printers) ? info.printers : (info.printers ? [info.printers] : []);
      const printers = list
        .filter((p) => p && typeof p.name === 'string')
        .map((p) => ({ name: p.name, isDefault: !!p.isDefault, offline: !!p.offline, status: Number(p.status) || 0 }));
      resolve({
        ok: !!info.ok,
        defaultPrinter: typeof info.defaultPrinter === 'string' ? info.defaultPrinter : '',
        printers,
        error: info.error || ''
      });
    } catch (err) {
      fallback.error = 'อ่านรายชื่อเครื่องพิมพ์ไม่สำเร็จ';
      resolve(fallback);
    }
  });
}

function runJobFile(jobFile) {
  return new Promise((resolve) => {
    const resultPath = jobFile + '.result.json';
    let child;
    try {
      child = spawn(POWERSHELL, [...PS_ARGS, path.join(ROOT, 'print-batch.ps1'), '-JobFile', jobFile], {
        windowsHide: true, cwd: ROOT
      });
    } catch (err) {
      return resolve({ ok: false, error: 'เรียก PowerShell ไม่สำเร็จ: ' + err.message });
    }

    let stderr = '';
    let stdout = '';
    let finished = false;
    let timer = null;

    const done = (forcedError) => {
      if (finished) return;
      finished = true;
      if (timer) clearTimeout(timer);
      let result = null;
      try { result = JSON.parse(fs.readFileSync(resultPath, 'utf8')); } catch (err) { /* handled below */ }
      if (result && typeof result === 'object') return resolve(result);
      const detail = (forcedError || stderr || stdout || 'ไม่ทราบสาเหตุ').trim().slice(0, 400);
      resolve({ ok: false, error: 'งานพิมพ์ล้มเหลว: ' + detail });
    };

    timer = setTimeout(() => {
      try { child.kill(); } catch (err) { /* ignore */ }
      done('หมดเวลารอเครื่องพิมพ์ (เกิน 5 นาที) กรุณาตรวจสอบสถานะเครื่องพิมพ์');
    }, PRINT_TIMEOUT_MS);

    child.stdout.on('data', (data) => { stdout += data.toString('utf8'); });
    child.stderr.on('data', (data) => { stderr += data.toString('utf8'); });
    child.on('error', (err) => done('เรียก PowerShell ไม่สำเร็จ: ' + err.message));
    child.on('close', () => done());
  });
}

function sanitizeSettings(raw) {
  const s = raw && typeof raw === 'object' ? raw : {};
  return {
    layout: ALLOWED_LAYOUTS.includes(Number(s.layout)) ? Number(s.layout) : 4,
    orientation: s.orientation === 'landscape' || s.orientation === 'portrait' ? s.orientation : 'auto',
    fit: s.fit === 'cover' ? 'cover' : 'contain',
    margin: ALLOWED_MARGINS.includes(Number(s.margin)) ? Number(s.margin) : 10,
    showName: !!s.showName,
    cutLine: !!s.cutLine,
    pageNumber: s.pageNumber !== false
  };
}

async function handleApi(req, res, url) {
  const method = req.method;
  const pathname = url.pathname;

  if (method === 'GET' && pathname === '/api/info') {
    const info = await runPrinterInfo();
    return sendJson(res, 200, Object.assign({ app: APP_ID, port: actualPort }, info));
  }

  if (method === 'POST' && pathname === '/api/jobs') {
    const body = await readJsonBody(req, 512 * 1024);
    const count = Number(body.count);
    if (!Number.isInteger(count) || count < 1 || count > MAX_IMAGES) {
      throw httpError(400, 'จำนวนภาพไม่ถูกต้อง (รองรับ 1-' + MAX_IMAGES + ' ภาพต่อชุด)');
    }
    const jobId = crypto.randomBytes(8).toString('hex');
    const dir = path.join(JOBS_ROOT, jobId);
    fs.mkdirSync(dir, { recursive: true });
    const rawNames = Array.isArray(body.names) ? body.names : [];
    const names = [];
    for (let i = 0; i < count; i++) names.push(cleanName(rawNames[i], 'image-' + (i + 1)));
    const job = {
      id: jobId,
      dir,
      createdAt: Date.now(),
      count,
      names,
      settings: sanitizeSettings(body.settings),
      printer: typeof body.printer === 'string' ? body.printer.trim().slice(0, 200) : '',
      images: new Array(count).fill(null),
      printing: false
    };
    jobs.set(jobId, job);
    return sendJson(res, 200, { ok: true, jobId });
  }

  const match = /^\/api\/jobs\/([a-f0-9]{16})(?:\/(images\/(\d+)|print))?$/.exec(pathname);
  if (!match) throw httpError(404, 'ไม่พบคำสั่งที่ร้องขอ');
  const job = jobs.get(match[1]);
  if (!job) throw httpError(404, 'ไม่พบงานพิมพ์นี้ (อาจถูกพิมพ์หรือล้างไปแล้ว)');

  if (method === 'PUT' && match[2] && match[2].indexOf('images/') === 0) {
    if (job.printing) throw httpError(409, 'งานนี้กำลังพิมพ์อยู่');
    const index = Number(match[3]);
    if (!Number.isInteger(index) || index < 0 || index >= job.count) throw httpError(400, 'ลำดับภาพไม่ถูกต้อง');
    const name = cleanName(url.searchParams.get('name'), job.names[index] || ('image-' + (index + 1)));
    const tmpPath = path.join(job.dir, 'upload-' + index + '.part');
    const size = await saveUpload(req, tmpPath, MAX_IMAGE_BYTES);
    const head = Buffer.alloc(16);
    const fd = fs.openSync(tmpPath, 'r');
    let bytesRead = 0;
    try { bytesRead = fs.readSync(fd, head, 0, 16, 0); } finally { fs.closeSync(fd); }
    const ext = sniffExtension(head.subarray(0, bytesRead));
    if (ext === '.img') {
      fs.rmSync(tmpPath, { force: true });
      throw httpError(415, 'ไฟล์ "' + name + '" ไม่ใช่ภาพที่พิมพ์ได้โดยตรง');
    }
    const finalPath = path.join(job.dir, 'image-' + index + ext);
    fs.renameSync(tmpPath, finalPath);
    if (job.images[index] && job.images[index].file !== finalPath) {
      try { fs.rmSync(job.images[index].file, { force: true }); } catch (err) { /* ignore */ }
    }
    job.images[index] = { file: finalPath, name, size };
    return sendJson(res, 200, { ok: true, index, size });
  }

  if (method === 'POST' && match[2] === 'print') {
    const body = await readJsonBody(req, 64 * 1024);
    if (job.printing) throw httpError(409, 'งานนี้กำลังพิมพ์อยู่');
    const missing = job.images.findIndex((img) => !img);
    if (missing >= 0) throw httpError(400, 'ยังส่งภาพไม่ครบ (' + (missing + 1) + '/' + job.count + ')');
    job.printing = true;

    const requestedPrinter = typeof body.printer === 'string' ? body.printer.trim().slice(0, 200) : '';
    const payload = Object.assign({
      printer: requestedPrinter || job.printer,
      images: job.images.map((img, i) => ({ name: img.name || job.names[i] || ('image-' + (i + 1)), path: img.file }))
    }, job.settings);

    const jobFile = path.join(job.dir, 'job.json');
    fs.writeFileSync(jobFile, JSON.stringify(payload), 'utf8');
    const startedAt = Date.now();
    let result;
    try {
      result = await runJobFile(jobFile);
    } finally {
      jobs.delete(job.id);
      removeDir(job.dir);
    }
    if (!result.ok) throw httpError(502, result.error || 'ส่งงานไปเครื่องพิมพ์ไม่สำเร็จ');
    return sendJson(res, 200, {
      ok: true,
      pages: Number(result.pages) || 0,
      printer: result.printer || payload.printer || 'เครื่องพิมพ์เริ่มต้น',
      ms: Date.now() - startedAt
    });
  }

  if (method === 'DELETE' && pathname === '/api/jobs/' + job.id) {
    if (job.printing) throw httpError(409, 'งานนี้กำลังพิมพ์อยู่');
    jobs.delete(job.id);
    removeDir(job.dir);
    return sendJson(res, 200, { ok: true });
  }

  throw httpError(405, 'ไม่อนุญาตวิธีนี้');
}

function serveStatic(req, res, pathname) {
  const entry = PUBLIC_FILES[pathname];
  if (!entry) return false;
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { 'Content-Type': 'text/plain; charset=utf-8', Allow: 'GET, HEAD' });
    res.end('Method not allowed');
    return true;
  }
  if (!entry[0]) {
    res.writeHead(204);
    res.end();
    return true;
  }
  fs.readFile(path.join(ROOT, entry[0]), (err, data) => {
    if (err) {
      res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Unable to load ' + entry[0]);
      return;
    }
    res.writeHead(200, {
      'Content-Type': entry[1],
      'Content-Length': data.length,
      'Cache-Control': 'no-cache',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer'
    });
    res.end(req.method === 'HEAD' ? undefined : data);
  });
  return true;
}

function isAllowedOrigin(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  return origin === 'http://' + HOST + ':' + actualPort || origin === 'http://localhost:' + actualPort;
}

function handler(req, res) {
  let url;
  try {
    url = new URL(req.url, 'http://' + HOST + ':' + actualPort);
  } catch (err) {
    res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
    res.end('Bad request');
    return;
  }

  if (url.pathname.indexOf('/api/') === 0) {
    if (!isAllowedOrigin(req)) {
      sendJson(res, 403, { ok: false, error: 'คำขอถูกปฏิเสธเพราะมาจากเว็บไซต์อื่น' });
      return;
    }
    handleApi(req, res, url).catch((err) => {
      const status = err && err.status ? err.status : 500;
      if (status >= 500) console.error('[api]', url.pathname, err && err.message ? err.message : err);
      sendJson(res, status, { ok: false, error: (err && err.message) || 'เกิดข้อผิดพลาดในเซิร์ฟเวอร์ในเครื่อง' });
    });
    return;
  }

  if (serveStatic(req, res, url.pathname)) return;

  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}

function sweepJobs() {
  const now = Date.now();
  for (const [id, job] of jobs) {
    if (!job.printing && now - job.createdAt > JOB_TTL_MS) {
      jobs.delete(id);
      removeDir(job.dir);
    }
  }
  try {
    for (const name of fs.readdirSync(JOBS_ROOT)) {
      const dir = path.join(JOBS_ROOT, name);
      if (jobs.has(name)) continue;
      let stat;
      try { stat = fs.statSync(dir); } catch (err) { continue; }
      if (stat.isDirectory() && now - stat.mtimeMs > 24 * 60 * 60 * 1000) removeDir(dir);
    }
  } catch (err) { /* ignore */ }
}

function openBrowser(url) {
  try {
    if (process.platform === 'win32') {
      spawn('cmd', ['/c', 'start', '', url], { detached: true, stdio: 'ignore', windowsHide: true }).unref();
    } else if (process.platform === 'darwin') {
      spawn('open', [url], { detached: true, stdio: 'ignore' }).unref();
    } else {
      spawn('xdg-open', [url], { detached: true, stdio: 'ignore' }).unref();
    }
  } catch (err) { /* the address is printed in the console as a fallback */ }
}

function probeExisting(port) {
  return new Promise((resolve) => {
    const req = http.get({ host: HOST, port, path: '/api/info', timeout: 900 }, (res) => {
      let data = '';
      res.setEncoding('utf8');
      res.on('data', (chunk) => { if (data.length < 8192) data += chunk; });
      res.on('end', () => {
        try { resolve(JSON.parse(data).app === APP_ID); } catch (err) { resolve(false); }
      });
    });
    req.on('timeout', () => { req.destroy(); resolve(false); });
    req.on('error', () => resolve(false));
  });
}

function startServer(port, attempt) {
  const server = http.createServer(handler);
  server.on('error', async (err) => {
    if (err.code === 'EADDRINUSE') {
      const ours = await probeExisting(port);
      if (ours) {
        const url = 'http://' + HOST + ':' + port + '/';
        console.log('Image Batch Print is already running: ' + url);
        if (OPEN_BROWSER) openBrowser(url);
        process.exit(0);
      }
      if (attempt < MAX_PORT_ATTEMPTS) return startServer(port + 1, attempt + 1);
    }
    console.error('Server error: ' + (err && err.message ? err.message : err));
    process.exit(1);
  });
  server.listen(port, HOST, () => {
    actualPort = port;
    const url = 'http://' + HOST + ':' + port + '/';
    console.log('Image Batch Print is running at ' + url);
    console.log('Keep this window open while using the app. Close it to stop the local print server.');
    if (OPEN_BROWSER) openBrowser(url);
  });
}

try {
  fs.mkdirSync(JOBS_ROOT, { recursive: true });
} catch (err) {
  console.error('Cannot prepare job folder: ' + err.message);
  process.exit(1);
}
sweepJobs();
setInterval(sweepJobs, 15 * 60 * 1000).unref();
startServer(BASE_PORT, 0);
