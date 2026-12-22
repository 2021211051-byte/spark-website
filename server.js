/* SPARK 火花服官网 + 论坛后端
 * 零依赖 Node 服务器：静态文件 + JSON 文件存储 + scrypt 密码哈希。
 * 启动：node server.js（默认端口 8000，可用 PORT 环境变量覆盖）
 * 数据保存在 data/db.json，删除该文件会清空所有账号与帖子。
 */
import http from 'node:http';
import { createReadStream, existsSync, mkdirSync, readFileSync, writeFileSync, renameSync } from 'node:fs';
import { dirname, extname, join, normalize } from 'node:path';
import { fileURLToPath } from 'node:url';
import { randomBytes, randomUUID, scryptSync, timingSafeEqual } from 'node:crypto';

const ROOT = dirname(fileURLToPath(import.meta.url));
const DATA_DIR = join(ROOT, 'data');
const DB_FILE = join(DATA_DIR, 'db.json');
const PORT = Number(process.env.PORT || 8000);
const SESSION_TTL = 1000 * 60 * 60 * 24 * 14; // 14 天

/* ---------- 数据存储 ---------- */
function loadDb() {
  if (!existsSync(DB_FILE)) return { users: [], posts: [] };
  try {
    const db = JSON.parse(readFileSync(DB_FILE, 'utf8'));
    return { users: db.users || [], posts: db.posts || [] };
  } catch {
    return { users: [], posts: [] };
  }
}
const db = loadDb();
function saveDb() {
  mkdirSync(DATA_DIR, { recursive: true });
  const tmp = DB_FILE + '.tmp';
  writeFileSync(tmp, JSON.stringify(db, null, 2));
  renameSync(tmp, DB_FILE);
}

function hashPassword(password, salt = randomBytes(16).toString('hex')) {
  return { salt, hash: scryptSync(password, salt, 64).toString('hex') };
}
function verifyPassword(password, user) {
  const hash = scryptSync(password, user.salt, 64);
  return hash.length === Buffer.from(user.hash, 'hex').length && timingSafeEqual(hash, Buffer.from(user.hash, 'hex'));
}
function findUser(username) {
  return db.users.find((u) => u.usernameLower === String(username).toLowerCase());
}
function publicUser(u) {
  return { username: u.username, role: u.role, spark: !!u.spark, createdAt: u.createdAt };
}

/* 内置双管理员：从 admin-seed.json（不入库）或环境变量 SPARK_ADMINS 读取，格式 "QevD:密码,joey:密码"。
 * 已存在的账号不会被覆盖；没有种子配置时跳过（本机 data/db.json 里已有账号）。 */
let seedAdmins = [];
if (existsSync(join(ROOT, 'admin-seed.json'))) {
  seedAdmins = JSON.parse(readFileSync(join(ROOT, 'admin-seed.json'), 'utf8'));
} else if (process.env.SPARK_ADMINS) {
  seedAdmins = process.env.SPARK_ADMINS.split(',').map((pair) => pair.split(':'));
}
for (const [username, password] of seedAdmins) {
  if (!username || !password) continue;
  if (!findUser(username)) {
    const { salt, hash } = hashPassword(password);
    db.users.push({
      id: randomUUID(), username, usernameLower: username.toLowerCase(),
      salt, hash, role: 'admin', spark: true, createdAt: Date.now(),
    });
    saveDb();
  }
}

/* ---------- 会话（内存，重启后需重新登录） ---------- */
const sessions = new Map();
function createSession(username) {
  const token = randomBytes(32).toString('hex');
  sessions.set(token, { username, expires: Date.now() + SESSION_TTL });
  return token;
}
function sessionUser(req) {
  const cookie = req.headers.cookie || '';
  const token = cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('spark_session='))?.slice(14);
  if (!token) return null;
  const session = sessions.get(token);
  if (!session || session.expires < Date.now()) { sessions.delete(token); return null; }
  return findUser(session.username) || null;
}

/* ---------- 工具 ---------- */
function send(res, status, data, headers = {}) {
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', ...headers });
  res.end(JSON.stringify(data));
}
function readBody(req) {
  return new Promise((resolve, reject) => {
    let body = '';
    req.on('data', (chunk) => {
      body += chunk;
      if (body.length > 64 * 1024) { reject(new Error('内容过长')); req.destroy(); }
    });
    req.on('end', () => {
      try { resolve(body ? JSON.parse(body) : {}); } catch { reject(new Error('请求格式错误')); }
    });
    req.on('error', reject);
  });
}
function decorate(item) {
  const author = findUser(item.author);
  return { ...item, authorRole: author?.role || 'user', authorSpark: !!author?.spark };
}

/* ---------- API ---------- */
const routes = {
  'POST /api/register': async (req, res) => {
    const { username = '', password = '' } = await readBody(req);
    const name = String(username).trim();
    if (!/^[\w一-龥-]{2,20}$/.test(name)) return send(res, 400, { error: '用户名需为 2-20 位字母、数字、下划线或中文' });
    if (String(password).length < 6) return send(res, 400, { error: '密码至少 6 位' });
    if (findUser(name)) return send(res, 409, { error: '用户名已被注册' });
    const { salt, hash } = hashPassword(String(password));
    const user = {
      id: randomUUID(), username: name, usernameLower: name.toLowerCase(),
      salt, hash, role: 'user', spark: false, createdAt: Date.now(),
    };
    db.users.push(user);
    saveDb();
    const token = createSession(user.username);
    send(res, 200, { user: publicUser(user) }, { 'Set-Cookie': `spark_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}` });
  },

  'POST /api/login': async (req, res) => {
    const { username = '', password = '' } = await readBody(req);
    const user = findUser(String(username).trim());
    if (!user || !verifyPassword(String(password), user)) return send(res, 401, { error: '用户名或密码错误' });
    const token = createSession(user.username);
    send(res, 200, { user: publicUser(user) }, { 'Set-Cookie': `spark_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${SESSION_TTL / 1000}` });
  },

  'POST /api/logout': async (req, res) => {
    const cookie = req.headers.cookie || '';
    const token = cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('spark_session='))?.slice(14);
    if (token) sessions.delete(token);
    send(res, 200, { ok: true }, { 'Set-Cookie': 'spark_session=; Path=/; HttpOnly; Max-Age=0' });
  },

  'GET /api/me': async (req, res) => {
    const user = sessionUser(req);
    send(res, 200, { user: user ? publicUser(user) : null });
  },

  'GET /api/posts': async (req, res) => {
    const posts = [...db.posts].sort((a, b) => b.createdAt - a.createdAt).map((p) => ({
      id: p.id, title: p.title, author: p.author, createdAt: p.createdAt,
      replyCount: p.replies.length, authorRole: decorate(p).authorRole, authorSpark: decorate(p).authorSpark,
    }));
    send(res, 200, { posts });
  },

  'POST /api/posts': async (req, res) => {
    const user = sessionUser(req);
    if (!user) return send(res, 401, { error: '请先登录再发帖' });
    const { title = '', content = '' } = await readBody(req);
    if (!String(title).trim() || !String(content).trim()) return send(res, 400, { error: '标题和内容不能为空' });
    if (String(title).length > 100) return send(res, 400, { error: '标题最多 100 字' });
    const post = {
      id: randomUUID(), title: String(title).trim(), content: String(content).trim(),
      author: user.username, createdAt: Date.now(), replies: [],
    };
    db.posts.push(post);
    saveDb();
    send(res, 200, { post: decorate(post) });
  },

  'GET /api/post': async (req, res, url) => {
    const post = db.posts.find((p) => p.id === url.searchParams.get('id'));
    if (!post) return send(res, 404, { error: '帖子不存在' });
    send(res, 200, { post: { ...decorate(post), replies: post.replies.map(decorate) } });
  },

  'POST /api/reply': async (req, res) => {
    const user = sessionUser(req);
    if (!user) return send(res, 401, { error: '请先登录再回复' });
    const { postId = '', content = '' } = await readBody(req);
    const post = db.posts.find((p) => p.id === postId);
    if (!post) return send(res, 404, { error: '帖子不存在' });
    if (!String(content).trim()) return send(res, 400, { error: '回复内容不能为空' });
    const reply = { id: randomUUID(), content: String(content).trim(), author: user.username, createdAt: Date.now() };
    post.replies.push(reply);
    saveDb();
    send(res, 200, { reply: decorate(reply) });
  },

  /* 管理员：查看所有账号。没有注销/删除账号的接口，任何账号都不能被删除。 */
  'GET /api/admin/users': async (req, res) => {
    const user = sessionUser(req);
    if (!user || user.role !== 'admin') return send(res, 403, { error: '仅管理员可查看账号列表' });
    send(res, 200, { users: db.users.map(publicUser) });
  },

  /* 管理员：授予 / 移除 SPARK 成员标签 */
  'POST /api/admin/spark': async (req, res) => {
    const user = sessionUser(req);
    if (!user || user.role !== 'admin') return send(res, 403, { error: '仅管理员可管理 SPARK 标签' });
    const { username = '', spark } = await readBody(req);
    const target = findUser(String(username).trim());
    if (!target) return send(res, 404, { error: '账号不存在' });
    target.spark = !!spark;
    saveDb();
    send(res, 200, { user: publicUser(target) });
  },
};

/* ---------- 静态文件 ---------- */
const MIME = {
  '.html': 'text/html; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8', '.json': 'application/json',
  '.png': 'image/png', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg',
  '.gif': 'image/gif', '.svg': 'image/svg+xml', '.webp': 'image/webp',
  '.ico': 'image/x-icon', '.woff2': 'font/woff2', '.mp4': 'video/mp4',
};

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, 'http://localhost');
  const route = routes[`${req.method} ${url.pathname}`];
  if (route) {
    try {
      await route(req, res, url);
    } catch (err) {
      send(res, 400, { error: err.message || '请求失败' });
    }
    return;
  }

  let pathname = decodeURIComponent(url.pathname);
  if (pathname === '/') pathname = '/index.html';
  const file = normalize(join(ROOT, pathname));
  /* 防目录穿越；data 目录与源码不对外提供 */
  if (!file.startsWith(ROOT) || pathname.startsWith('/data/') || pathname.startsWith('/server.js')) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  if (!existsSync(file)) { res.writeHead(404); res.end('Not Found'); return; }
  res.writeHead(200, { 'Content-Type': MIME[extname(file)] || 'application/octet-stream' });
  createReadStream(file).pipe(res);
});

server.listen(PORT, '0.0.0.0', () => {
  console.log(`SPARK 网站已启动: http://localhost:${PORT}`);
});
