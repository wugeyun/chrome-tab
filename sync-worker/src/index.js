/**
 * Anonymous sync API for 武哥新标签页.
 * Stores only opaque ciphertext; clients hold the encryption key in the sync code.
 * Rotated codes are revoked: ciphertext removed, slot marked revoked (no recreate).
 */

const ID_RE = /^[a-f0-9]{24}$/;
const MAX_CIPHERTEXT_CHARS = 96_000; // ~64KB binary after base64url
const RATE_WINDOW_MS = 60_000;
const RATE_LIMIT = 120;
/** Idle slots auto-expire; each successful write refreshes the TTL. */
const KV_TTL_SECONDS = 180 * 24 * 60 * 60;

/** @type {Map<string, { count: number, resetAt: number }>} */
const rateMap = new Map();

const CORS_HEADERS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, If-Match",
  "Access-Control-Expose-Headers": "ETag, X-Revision",
  "Access-Control-Max-Age": "86400",
};

export default {
  /**
   * @param {Request} request
   * @param {{ SYNC_KV: KVNamespace }} env
   */
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: CORS_HEADERS });
    }

    const ip = request.headers.get("CF-Connecting-IP") || "unknown";
    if (!allowRequest(ip)) {
      return json({ error: "rate_limited" }, 429);
    }

    const url = new URL(request.url);
    if (request.method === "GET" && (url.pathname === "/privacy" || url.pathname === "/privacy/")) {
      return privacyResponse();
    }

    const match = url.pathname.match(/^\/v1\/sync\/([a-f0-9]{24})$/i);
    if (!match) {
      return json({ error: "not_found" }, 404);
    }

    const id = match[1].toLowerCase();
    if (!ID_RE.test(id)) {
      return json({ error: "invalid_id" }, 400);
    }

    if (request.method === "GET") {
      return handleGet(env, id);
    }
    if (request.method === "PUT") {
      return handlePut(env, id, request);
    }
    if (request.method === "DELETE") {
      return handleDelete(env, id);
    }
    return json({ error: "method_not_allowed" }, 405);
  },
};

/**
 * @param {string} ip
 */
function allowRequest(ip) {
  const now = Date.now();
  const entry = rateMap.get(ip);
  if (!entry || now >= entry.resetAt) {
    rateMap.set(ip, { count: 1, resetAt: now + RATE_WINDOW_MS });
    return true;
  }
  if (entry.count >= RATE_LIMIT) return false;
  entry.count += 1;
  return true;
}

/**
 * @param {{ SYNC_KV: KVNamespace }} env
 * @param {string} id
 */
async function readRecord(env, id) {
  const raw = await env.SYNC_KV.get(kvKey(id), "text");
  if (!raw) return null;
  try {
    return JSON.parse(raw);
  } catch {
    return { corrupt: true };
  }
}

/**
 * @param {{ SYNC_KV: KVNamespace }} env
 * @param {string} id
 */
async function handleGet(env, id) {
  const parsed = await readRecord(env, id);
  if (!parsed) {
    return json({ ciphertext: null, revision: 0 }, 200, {
      ETag: '"0"',
      "X-Revision": "0",
    });
  }
  if (parsed.corrupt) {
    return json({ error: "corrupt" }, 500);
  }
  if (parsed.revoked) {
    return json({ error: "revoked" }, 410, {
      "X-Revision": String(Number(parsed.revision) || 0),
    });
  }

  const revision = Number(parsed.revision) || 0;
  const ciphertext =
    typeof parsed.ciphertext === "string" ? parsed.ciphertext : null;

  return json(
    { ciphertext, revision },
    200,
    {
      ETag: `"${revision}"`,
      "X-Revision": String(revision),
    }
  );
}

/**
 * @param {{ SYNC_KV: KVNamespace }} env
 * @param {string} id
 * @param {Request} request
 */
async function handlePut(env, id, request) {
  let body;
  try {
    body = await request.json();
  } catch {
    return json({ error: "invalid_json" }, 400);
  }

  const ciphertext = body?.ciphertext;
  if (typeof ciphertext !== "string" || !ciphertext) {
    return json({ error: "ciphertext_required" }, 400);
  }
  if (ciphertext.length > MAX_CIPHERTEXT_CHARS) {
    return json({ error: "payload_too_large" }, 413);
  }

  const expected =
    parseRevision(request.headers.get("If-Match")) ??
    (Number.isFinite(Number(body?.revision)) ? Number(body.revision) : null);

  if (expected === null) {
    return json({ error: "revision_required" }, 400);
  }

  const existing = await readRecord(env, id);
  if (existing?.corrupt) {
    return json({ error: "corrupt" }, 500);
  }
  if (existing?.revoked) {
    return json({ error: "revoked" }, 410);
  }

  const currentRevision = existing ? Number(existing.revision) || 0 : 0;

  if (expected !== currentRevision) {
    return json(
      { error: "conflict", revision: currentRevision },
      409,
      {
        ETag: `"${currentRevision}"`,
        "X-Revision": String(currentRevision),
      }
    );
  }

  const nextRevision = currentRevision + 1;
  const record = {
    ciphertext,
    revision: nextRevision,
    updatedAt: Date.now(),
  };
  await env.SYNC_KV.put(kvKey(id), JSON.stringify(record), {
    expirationTtl: KV_TTL_SECONDS,
  });

  return json(
    { ok: true, revision: nextRevision },
    200,
    {
      ETag: `"${nextRevision}"`,
      "X-Revision": String(nextRevision),
    }
  );
}

/**
 * Revoke a sync slot: drop ciphertext, mark revoked so old codes cannot recreate it.
 * @param {{ SYNC_KV: KVNamespace }} env
 * @param {string} id
 */
async function handleDelete(env, id) {
  const existing = await readRecord(env, id);
  if (existing?.corrupt) {
    return json({ error: "corrupt" }, 500);
  }
  if (existing?.revoked) {
    return json({ ok: true, revoked: true, revision: Number(existing.revision) || 0 });
  }

  const currentRevision = existing ? Number(existing.revision) || 0 : 0;
  const nextRevision = currentRevision + 1;
  await env.SYNC_KV.put(
    kvKey(id),
    JSON.stringify({
      revoked: true,
      revision: nextRevision,
      updatedAt: Date.now(),
    }),
    { expirationTtl: KV_TTL_SECONDS }
  );

  return json(
    { ok: true, revoked: true, revision: nextRevision },
    200,
    {
      ETag: `"${nextRevision}"`,
      "X-Revision": String(nextRevision),
    }
  );
}

/** @param {string} id */
function kvKey(id) {
  return `sync:${id}`;
}

/** @param {string | null} value */
function parseRevision(value) {
  if (!value) return null;
  const cleaned = value.trim().replace(/^W\//, "").replace(/"/g, "");
  if (!/^\d+$/.test(cleaned)) return null;
  return Number(cleaned);
}

/**
 * @param {unknown} data
 * @param {number} status
 * @param {Record<string, string>} [extra]
 */
function json(data, status = 200, extra = {}) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
      ...CORS_HEADERS,
      ...extra,
    },
  });
}

function privacyResponse() {
  const html = `<!DOCTYPE html>
<html lang="zh-CN">
  <head>
    <meta charset="UTF-8" />
    <meta name="viewport" content="width=device-width, initial-scale=1" />
    <title>隐私政策 · 武哥新标签页</title>
    <style>
      body { margin: 0; font: 16px/1.7 -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; color: #1f2328; background: #f6f8fa; }
      main { max-width: 760px; margin: 40px auto; padding: 32px; background: #fff; border-radius: 16px; }
      h1, h2 { line-height: 1.3; }
      a { color: #0969da; }
      code { font-family: ui-monospace, SFMono-Regular, Menlo, monospace; }
    </style>
  </head>
  <body>
    <main>
      <h1>隐私政策 · 武哥新标签页</h1>
      <p>最后更新：2026-12-26</p>
      <p>「武哥新标签页」是一款浏览器扩展，适用于 Microsoft Edge 和 Google Chrome，用于替换并自定义浏览器新标签页，展示你固定的网页卡片。当前发布版本为 1.10.6。</p>
      <p>The use of information received from Google APIs will adhere to the <a href="https://developer.chrome.com/docs/webstore/program-policies/user-data">Chrome Web Store User Data Policy</a>, including the Limited Use requirements.</p>
      <h2>我们处理哪些数据</h2>
      <p>默认情况下，本扩展不会把你的浏览记录或个人信息上传到我们的服务器。下列数据默认只保存在你本机浏览器的扩展存储中：</p>
      <ul>
        <li>卡片名称与网址</li>
        <li>主题偏好</li>
        <li>最近搜索词</li>
        <li>用户主动开启云同步时保存在本机的同步码</li>
      </ul>
      <p>在新标签页搜索框输入内容时，扩展只使用本机搜索历史做联想，并按你浏览器当前默认搜索引擎发起搜索。搜索词只用于本机联想和本次搜索。</p>
      <p>若你在选项页主动开启云同步，扩展会将卡片列表（及删除记录）在本地用同步码派生的密钥做端到端加密后，上传到由发布者运维的同步服务 <code>https://tab.wuge.xyz</code>（基于 Cloudflare Workers + KV）。服务端只存储密文与版本号，无法读取卡片明文。同步码即密钥，只保存在你的设备上，不会上传。未开启同步则不会向该服务发送卡片数据。云端密文在约 180 天无写入后自动删除；你更新或作废同步码后，旧槽位也会被作废。</p>
      <p>同步请求到达服务器时，服务器会短暂使用请求的 IP 地址做频率限制。该 IP 只用于当次限流判断，不会写入同步数据，也不会用于定位或画像。</p>
      <p>书签面板只在本机读取书签树用于展示和跳转，不会修改书签，也不会把书签同步到服务器。</p>
      <p>点击工具栏图标时，扩展会读取当前标签页的标题和网址，便于你一键添加到新标签页。这些页面标题和网址属于网站内容与浏览相关信息，默认只用于在本机生成和打开卡片。</p>
      <h2>你可以如何管理这些数据</h2>
      <ul>
        <li>卡片、主题和最近搜索词可在扩展的新标签页或选项页中查看、修改或删除。</li>
        <li>卸载扩展会清除该浏览器中由本扩展保存的本机数据。</li>
        <li>云同步可随时在选项页关闭。关闭后，扩展不再向同步服务上传新的卡片数据。</li>
        <li>如需查询或删除与隐私相关的问题，可通过下方邮箱联系发布者。</li>
      </ul>
      <h2>权限说明</h2>
      <ul>
        <li><strong>storage</strong>：在本机保存卡片、主题设置、最近搜索词与同步配置</li>
        <li><strong>activeTab</strong>：在你点击工具栏图标时读取当前标签页标题与网址，便于一键添加</li>
        <li><strong>favicon</strong>：显示网站图标</li>
        <li><strong>search</strong>：在新标签页搜索框中按浏览器默认搜索引擎发起搜索</li>
        <li><strong>bookmarks</strong>：读取本机书签树，供新标签页书签面板展示与跳转</li>
        <li><strong>host_permissions（同步服务域名）</strong>：仅在开启云同步时用于拉取或上传加密同步数据</li>
      </ul>
      <h2>分享链接</h2>
      <p>可选的导入/导出功能会把卡片数据编码进 URL 的 hash 片段（形如 <code>#wuge=...</code>）。该数据仅存在于你复制或打开的链接中，不会上传到 GitHub 或其他第三方服务。打开本扩展 GitHub 仓库中的分享链接时，扩展只读取该链接里的卡片数据，并把导入带到选项页。</p>
      <h2>数据使用限制</h2>
      <p>我们仅将上述数据用于提供「武哥新标签页」这一单一用途，不会出售用户数据，也不会将其用于广告、信用评估或与该用途无关的目的。除提供云同步所必需的加密传输外，我们不会把用户数据转给第三方。</p>
      <h2>联系方式</h2>
      <p>如有隐私相关问题，请发送邮件至：<a href="mailto:hswddan@gmail.com">hswddan@gmail.com</a></p>
      <p>本扩展以 MIT 协议开源：<a href="https://github.com/wugeyun/chrome-tab">https://github.com/wugeyun/chrome-tab</a></p>
    </main>
  </body>
</html>`;

  return new Response(html, {
    status: 200,
    headers: {
      "Content-Type": "text/html; charset=utf-8",
      "Cache-Control": "public, max-age=300",
    },
  });
}
