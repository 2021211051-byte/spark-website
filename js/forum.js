(function () {
  "use strict";

  const $ = (sel) => document.querySelector(sel);
  let me = null;
  let authMode = "login";
  let currentPostId = null;

  /* ---------- 导航栏 ---------- */
  $("#nav-toggle").addEventListener("click", () => $("#nav-links").classList.toggle("open"));

  /* ---------- 工具 ---------- */
  async function api(path, body) {
    const res = await fetch(path, {
      method: body ? "POST" : "GET",
      headers: body ? { "Content-Type": "application/json" } : undefined,
      body: body ? JSON.stringify(body) : undefined,
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || "请求失败");
    return data;
  }
  function esc(text) {
    const div = document.createElement("div");
    div.textContent = text;
    return div.innerHTML;
  }
  function timeStr(ts) {
    return new Date(ts).toLocaleString("zh-CN", { hour12: false });
  }
  /* SPARK 前缀：管理员 > 成员；成员带图标 + 高亮 */
  function badge(role, spark) {
    if (role === "admin") return '<span class="badge badge-admin">SPARK管理员</span>';
    if (spark) return '<span class="badge badge-spark"><img src="assets/icon.png" alt="">SPARK成员</span>';
    return "";
  }
  function meta(author, role, spark, time) {
    return `${badge(role, spark)}<span class="author">${esc(author)}</span><span class="time">${timeStr(time)}</span>`;
  }

  /* ---------- 登录状态 ---------- */
  function renderMe() {
    $("#nav-auth").hidden = !!me;
    $("#nav-user").hidden = !me;
    $("#nav-logout").hidden = !me;
    $("#new-post").hidden = !me;
    $("#login-hint").hidden = !!me;
    $("#auth-card").hidden = true;
    if (me) {
      $("#nav-user").innerHTML = badge(me.role, me.spark) + esc(me.username);
    }
    if (me && me.role === "admin") loadAdminUsers();
    else $("#admin-panel").hidden = true;
    $("#new-reply").hidden = !me || !currentPostId;
  }

  function showAuth(mode) {
    authMode = mode;
    $("#auth-card").hidden = false;
    $("#tab-login").classList.toggle("active", mode === "login");
    $("#tab-register").classList.toggle("active", mode === "register");
    $("#auth-submit").textContent = mode === "login" ? "登录" : "注册";
    $("#auth-error").textContent = "";
    $("#auth-username").focus();
  }

  $("#nav-auth").addEventListener("click", (e) => { e.preventDefault(); showAuth("login"); });
  $("#hint-login").addEventListener("click", (e) => { e.preventDefault(); showAuth("login"); });
  $("#tab-login").addEventListener("click", () => showAuth("login"));
  $("#tab-register").addEventListener("click", () => showAuth("register"));

  $("#auth-submit").addEventListener("click", async () => {
    try {
      const data = await api(authMode === "login" ? "/api/login" : "/api/register", {
        username: $("#auth-username").value,
        password: $("#auth-password").value,
      });
      me = data.user;
      renderMe();
      loadPosts();
    } catch (err) {
      $("#auth-error").textContent = err.message;
    }
  });
  $("#auth-password").addEventListener("keydown", (e) => { if (e.key === "Enter") $("#auth-submit").click(); });

  $("#nav-logout").addEventListener("click", async (e) => {
    e.preventDefault();
    await api("/api/logout", {});
    me = null;
    currentPostId = null;
    $("#post-detail").hidden = true;
    $("#post-list").hidden = false;
    renderMe();
  });

  /* ---------- 帖子列表 ---------- */
  async function loadPosts() {
    const { posts } = await api("/api/posts");
    $("#post-list").innerHTML = posts.length ? posts.map((p) => `
      <a class="post-card" href="#" data-id="${p.id}">
        <h3>${esc(p.title)}</h3>
        <p class="post-meta">${meta(p.author, p.authorRole, p.authorSpark, p.createdAt)}
          <span class="reply-count">${p.replyCount} 条回复</span></p>
      </a>`).join("") : '<p class="empty">还没有帖子，来发第一帖吧！</p>';
    document.querySelectorAll(".post-card").forEach((card) => {
      card.addEventListener("click", (e) => { e.preventDefault(); openPost(card.dataset.id); });
    });
  }

  /* ---------- 发帖 ---------- */
  $("#post-submit").addEventListener("click", async () => {
    try {
      const { post } = await api("/api/posts", { title: $("#post-title").value, content: $("#post-content").value });
      $("#post-title").value = "";
      $("#post-content").value = "";
      $("#post-error").textContent = "";
      openPost(post.id);
    } catch (err) {
      $("#post-error").textContent = err.message;
    }
  });

  /* ---------- 帖子详情 + 回复 ---------- */
  async function openPost(id) {
    const { post } = await api("/api/post?id=" + encodeURIComponent(id));
    currentPostId = id;
    $("#post-list").hidden = true;
    $("#post-detail").hidden = false;
    $("#detail-title").textContent = post.title;
    $("#detail-meta").innerHTML = meta(post.author, post.authorRole, post.authorSpark, post.createdAt);
    $("#detail-content").textContent = post.content;
    $("#reply-list").innerHTML = post.replies.map((r) => `
      <div class="reply-card">
        <p class="post-meta">${meta(r.author, r.authorRole, r.authorSpark, r.createdAt)}</p>
        <p class="post-content">${esc(r.content)}</p>
      </div>`).join("");
    $("#new-reply").hidden = !me;
    window.scrollTo({ top: 0 });
  }

  $("#back-to-list").addEventListener("click", (e) => {
    e.preventDefault();
    currentPostId = null;
    $("#post-detail").hidden = true;
    $("#post-list").hidden = false;
    loadPosts();
  });

  $("#reply-submit").addEventListener("click", async () => {
    try {
      await api("/api/reply", { postId: currentPostId, content: $("#reply-content").value });
      $("#reply-content").value = "";
      $("#reply-error").textContent = "";
      openPost(currentPostId);
    } catch (err) {
      $("#reply-error").textContent = err.message;
    }
  });

  /* ---------- 管理员面板 ---------- */
  async function loadAdminUsers() {
    try {
      const { users } = await api("/api/admin/users");
      $("#admin-panel").hidden = false;
      $("#admin-users").innerHTML = users.map((u) => `
        <tr>
          <td>${esc(u.username)}</td>
          <td>${u.role === "admin" ? "SPARK管理员" : u.spark ? "SPARK成员" : "注册用户"}</td>
          <td>${timeStr(u.createdAt)}</td>
          <td><button class="spark-toggle ${u.spark ? "on" : ""}" data-name="${esc(u.username)}" data-spark="${u.spark}" type="button">
            ${u.spark ? "✓ 已授予（点击移除）" : "授予 SPARK 标签"}</button></td>
        </tr>`).join("");
      document.querySelectorAll(".spark-toggle").forEach((btn) => {
        btn.addEventListener("click", async () => {
          await api("/api/admin/spark", { username: btn.dataset.name, spark: btn.dataset.spark !== "true" });
          loadAdminUsers();
          loadPosts();
        });
      });
    } catch {
      $("#admin-panel").hidden = true;
    }
  }

  /* ---------- 启动 ---------- */
  (async function init() {
    try {
      const data = await api("/api/me");
      me = data.user;
    } catch { /* 未登录 */ }
    renderMe();
    loadPosts();
  })();
})();
