/* SPARK 论坛后端 · Cloudflare Pages Functions + D1 版
 * 路由：functions/api/[[path]].js 捕获 /api/* 的所有请求。
 * 与本地 server.js 的接口完全一致，前端 js/forum.js 不用改。
 * 绑定：D1 数据库名为 DB；管理员种子从密钥 SPARK_ADMINS 读取（"QevD:密码,joey:密码"）。
 * 密码用 PBKDF2-SHA256（WebCrypto 原生支持），与本地 scrypt 不互通，云端独立建号。
 */

const SESSION_TTL = 1000 * 60 * 60 * 24 * 14;

/* ---------- 密码 ---------- */
async function hashPassword(password, saltHex) {
  const salt = saltHex
    ? Uint8Array.from(saltHex.match(/../g), (h) => parseInt(h, 16))
    : crypto.getRandomValues(new Uint8Array(16));
  const key = await crypto.subtle.importKey('raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits']);
  const bits = await crypto.subtle.deriveBits({ name: 'PBKDF2', hash: 'SHA-256', salt, iterations: 100000 }, key, 256);
  const hex = (buf) => [...new Uint8Array(buf)].map((b) => b.toString(16).padStart(2, '0')).join('');
  return { salt: hex(salt), hash: hex(bits) };
}
async function verifyPassword(password, user) {
  const { hash } = await hashPassword(password, user.salt);
  if (hash.length !== user.hash.length) return false;
  let diff = 0;
  for (let i = 0; i < hash.length; i++) diff |= hash.charCodeAt(i) ^ user.hash.charCodeAt(i);
  return diff === 0;
}

/* ---------- 工具 ---------- */
const json = (data, status = 200, headers = {}) =>
  new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json; charset=utf-8', ...headers } });
const sessionCookie = (token) =>
  `spark_session=${token}; Path=/; HttpOnly; SameSite=Lax; Secure; Max-Age=${SESSION_TTL / 1000}`;
const publicUser = (u) => ({ username: u.username, role: u.role, spark: !!u.spark, createdAt: u.createdAt });
const findUser = (env, username) =>
  env.DB.prepare('SELECT * FROM users WHERE usernameLower = ?').bind(String(username).toLowerCase()).first();

async function sessionUser(request, env) {
  const cookie = request.headers.get('Cookie') || '';
  const token = cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('spark_session='))?.slice(14);
  if (!token) return null;
  const session = await env.DB.prepare('SELECT * FROM sessions WHERE token = ?').bind(token).first();
  if (!session) return null;
  if (session.expires < Date.now()) {
    await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
    return null;
  }
  return findUser(env, session.username);
}
async function createSession(env, username) {
  const token = [...crypto.getRandomValues(new Uint8Array(32))].map((b) => b.toString(16).padStart(2, '0')).join('');
  await env.DB.prepare('INSERT INTO sessions (token, username, expires) VALUES (?, ?, ?)')
    .bind(token, username, Date.now() + SESSION_TTL).run();
  return token;
}

/* 管理员种子：每个 isolate 只补建一次；已存在的账号不会被覆盖 */
let seeded = false;
async function ensureSeeds(env) {
  if (seeded || !env.SPARK_ADMINS) return;
  seeded = true;
  for (const pair of String(env.SPARK_ADMINS).split(',')) {
    const [username, password] = pair.split(':');
    if (!username || !password) continue;
    if (await findUser(env, username)) continue;
    const { salt, hash } = await hashPassword(password);
    await env.DB.prepare('INSERT INTO users (id, username, usernameLower, salt, hash, role, spark, createdAt) VALUES (?, ?, ?, ?, ?, ?, 1, ?)')
      .bind(crypto.randomUUID(), username, username.toLowerCase(), salt, hash, 'admin', Date.now()).run();
  }
}

/* 把作者当前的 role / spark 贴到帖子或回复上（打标签实时生效） */
function decorator(users) {
  return (item) => {
    const author = users.get(String(item.author).toLowerCase());
    return { ...item, authorRole: author?.role || 'user', authorSpark: !!author?.spark };
  };
}
async function allUsersMap(env) {
  const { results } = await env.DB.prepare('SELECT * FROM users').all();
  return new Map(results.map((u) => [u.usernameLower, u]));
}

/* ---------- 路由 ---------- */
export async function onRequest(context) {
  const { request, env } = context;
  const url = new URL(request.url);
  const method = request.method;
  const path = url.pathname;
  await ensureSeeds(env);

  try {
    /* 注册 */
    if (method === 'POST' && path === '/api/register') {
      const { username = '', password = '' } = await request.json();
      const name = String(username).trim();
      if (!/^[\w一-龥-]{2,20}$/.test(name)) return json({ error: '用户名需为 2-20 位字母、数字、下划线或中文' }, 400);
      if (String(password).length < 6) return json({ error: '密码至少 6 位' }, 400);
      if (await findUser(env, name)) return json({ error: '用户名已被注册' }, 409);
      const { salt, hash } = await hashPassword(String(password));
      const user = { username: name, role: 'user', spark: 0, createdAt: Date.now() };
      await env.DB.prepare('INSERT INTO users (id, username, usernameLower, salt, hash, role, spark, createdAt) VALUES (?, ?, ?, ?, ?, ?, 0, ?)')
        .bind(crypto.randomUUID(), name, name.toLowerCase(), salt, hash, 'user', user.createdAt).run();
      return json({ user: publicUser(user) }, 200, { 'Set-Cookie': sessionCookie(await createSession(env, name)) });
    }

    /* 登录 */
    if (method === 'POST' && path === '/api/login') {
      const { username = '', password = '' } = await request.json();
      const user = await findUser(env, String(username).trim());
      if (!user || !(await verifyPassword(String(password), user))) return json({ error: '用户名或密码错误' }, 401);
      return json({ user: publicUser(user) }, 200, { 'Set-Cookie': sessionCookie(await createSession(env, user.username)) });
    }

    /* 退出 */
    if (method === 'POST' && path === '/api/logout') {
      const cookie = request.headers.get('Cookie') || '';
      const token = cookie.split(';').map((s) => s.trim()).find((s) => s.startsWith('spark_session='))?.slice(14);
      if (token) await env.DB.prepare('DELETE FROM sessions WHERE token = ?').bind(token).run();
      return json({ ok: true }, 200, { 'Set-Cookie': 'spark_session=; Path=/; HttpOnly; Secure; Max-Age=0' });
    }

    /* 当前用户 */
    if (method === 'GET' && path === '/api/me') {
      const user = await sessionUser(request, env);
      return json({ user: user ? publicUser(user) : null });
    }

    /* 帖子列表 */
    if (method === 'GET' && path === '/api/posts') {
      const [{ results: posts }, users] = await Promise.all([
        env.DB.prepare('SELECT p.*, (SELECT COUNT(*) FROM replies r WHERE r.postId = p.id) AS replyCount FROM posts p ORDER BY createdAt DESC').all(),
        allUsersMap(env),
      ]);
      const decorate = decorator(users);
      return json({
        posts: posts.map((p) => ({
          id: p.id, title: p.title, author: p.author, createdAt: p.createdAt,
          replyCount: p.replyCount, authorRole: decorate(p).authorRole, authorSpark: decorate(p).authorSpark,
        })),
      });
    }

    /* 发帖 */
    if (method === 'POST' && path === '/api/posts') {
      const user = await sessionUser(request, env);
      if (!user) return json({ error: '请先登录再发帖' }, 401);
      const { title = '', content = '' } = await request.json();
      if (!String(title).trim() || !String(content).trim()) return json({ error: '标题和内容不能为空' }, 400);
      if (String(title).length > 100) return json({ error: '标题最多 100 字' }, 400);
      const post = { id: crypto.randomUUID(), title: String(title).trim(), content: String(content).trim(), author: user.username, createdAt: Date.now() };
      await env.DB.prepare('INSERT INTO posts (id, title, content, author, createdAt) VALUES (?, ?, ?, ?, ?)')
        .bind(post.id, post.title, post.content, post.author, post.createdAt).run();
      return json({ post: { ...post, authorRole: user.role, authorSpark: !!user.spark } });
    }

    /* 帖子详情 */
    if (method === 'GET' && path === '/api/post') {
      const post = await env.DB.prepare('SELECT * FROM posts WHERE id = ?').bind(url.searchParams.get('id')).first();
      if (!post) return json({ error: '帖子不存在' }, 404);
      const [{ results: replies }, users] = await Promise.all([
        env.DB.prepare('SELECT * FROM replies WHERE postId = ? ORDER BY createdAt').bind(post.id).all(),
        allUsersMap(env),
      ]);
      const decorate = decorator(users);
      return json({ post: { ...decorate(post), replies: replies.map(decorate) } });
    }

    /* 回复 */
    if (method === 'POST' && path === '/api/reply') {
      const user = await sessionUser(request, env);
      if (!user) return json({ error: '请先登录再回复' }, 401);
      const { postId = '', content = '' } = await request.json();
      const post = await env.DB.prepare('SELECT id FROM posts WHERE id = ?').bind(postId).first();
      if (!post) return json({ error: '帖子不存在' }, 404);
      if (!String(content).trim()) return json({ error: '回复内容不能为空' }, 400);
      const reply = { id: crypto.randomUUID(), postId, content: String(content).trim(), author: user.username, createdAt: Date.now() };
      await env.DB.prepare('INSERT INTO replies (id, postId, content, author, createdAt) VALUES (?, ?, ?, ?, ?)')
        .bind(reply.id, postId, reply.content, reply.author, reply.createdAt).run();
      return json({ reply: { ...reply, authorRole: user.role, authorSpark: !!user.spark } });
    }

    /* 管理员：所有账号（不提供任何删除/注销接口） */
    if (method === 'GET' && path === '/api/admin/users') {
      const user = await sessionUser(request, env);
      if (!user || user.role !== 'admin') return json({ error: '仅管理员可查看账号列表' }, 403);
      const { results } = await env.DB.prepare('SELECT * FROM users ORDER BY createdAt').all();
      return json({ users: results.map(publicUser) });
    }

    /* 管理员：授予 / 移除 SPARK 标签 */
    if (method === 'POST' && path === '/api/admin/spark') {
      const user = await sessionUser(request, env);
      if (!user || user.role !== 'admin') return json({ error: '仅管理员可管理 SPARK 标签' }, 403);
      const { username = '', spark } = await request.json();
      const target = await findUser(env, String(username).trim());
      if (!target) return json({ error: '账号不存在' }, 404);
      await env.DB.prepare('UPDATE users SET spark = ? WHERE usernameLower = ?').bind(spark ? 1 : 0, target.usernameLower).run();
      return json({ user: publicUser({ ...target, spark: spark ? 1 : 0 }) });
    }

    return json({ error: 'Not Found' }, 404);
  } catch (err) {
    return json({ error: '请求失败：' + (err.message || String(err)) }, 400);
  }
}
