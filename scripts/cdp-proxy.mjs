#!/usr/bin/env node
// CDP Proxy - 通过 HTTP API 操控用户日常浏览器（Chrome / Edge / Chromium 等）
// 要求：浏览器已开启 remote debugging（chrome://inspect#remote-debugging toggle）
// Node.js 22+（使用原生 WebSocket）

import http from 'node:http';
import { URL } from 'node:url';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import net from 'node:net';
import { selectBrowser, findFallbackPort } from './browser-discovery.mjs';

// --- 解析命令行 --browser 参数（本次启动用哪个浏览器）---
function parseBrowserArg() {
  const argv = process.argv.slice(2);
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--browser' && argv[i + 1]) return argv[i + 1];
    if (argv[i].startsWith('--browser=')) return argv[i].slice('--browser='.length);
  }
  return null;
}
const BROWSER_OVERRIDE = parseBrowserArg();

const PORT = parseInt(process.env.CDP_PROXY_PORT || '3456');
let ws = null;
let cmdId = 0;
const pending = new Map(); // id -> {resolve, timer}
const sessions = new Map(); // targetId -> sessionId
const managedTabs = new Map(); // targetId -> { lastAccessed: number }
const TAB_IDLE_TIMEOUT = parseInt(process.env.CDP_TAB_IDLE_TIMEOUT || '900000'); // 15 min default
const CLEANUP_INTERVAL = 60000; // sweep every 60s

// --- WebSocket 兼容层 ---
let WS;
if (typeof globalThis.WebSocket !== 'undefined') {
  // Node 22+ 原生 WebSocket（浏览器兼容 API）
  WS = globalThis.WebSocket;
} else {
  // 回退到 ws 模块
  try {
    WS = (await import('ws')).default;
  } catch {
    console.error('[CDP Proxy] 错误：Node.js 版本 < 22 且未安装 ws 模块');
    console.error('  解决方案：升级到 Node.js 22+ 或执行 npm install -g ws');
    process.exit(1);
  }
}

// proxy 启动时连接到的浏览器（用于 /health 暴露给 check-deps 比较）
let connectedBrowser = null; // { id, label, source }

// pin 首次成功连接的浏览器 id。重连时只接受同一 id，避免悄悄降级到别的浏览器。
let pinnedBrowserId = null;

// --- 自动发现浏览器调试端口 ---
// 决策完全委派给 browser-discovery.selectBrowser；此处只做日志和返回结构包装。
async function discoverChromePort() {
  const result = await selectBrowser(BROWSER_OVERRIDE);
  if (result.kind === 'ok') {
    if (pinnedBrowserId && pinnedBrowserId !== result.browser.id) {
      throw new Error(
        `本次连接的浏览器已经是 ${pinnedBrowserId}，不会自动切到 ${result.browser.id}。` +
        `如果想换成 ${result.browser.id}，请先在终端运行 pkill -f cdp-proxy.mjs 重置。`
      );
    }
    pinnedBrowserId = result.browser.id;
    connectedBrowser = { id: result.browser.id, label: result.browser.label, source: result.source };
    const tag = result.source === 'override' ? '[--browser 指定]' : '[config.env 偏好]';
    console.log(`[CDP Proxy] 选用 ${result.browser.label} (端口 ${result.browser.port}${result.browser.wsPath ? '，带 wsPath' : ''}) ${tag}`);
    return { port: result.browser.port, wsPath: result.browser.wsPath };
  }
  // mismatch：有显式偏好但未检测到 —— 硬错，绝不降级
  if (result.kind === 'mismatch') {
    const expected = result.override || result.configured;
    const src = result.source === 'override' ? '本次指定' : '默认偏好';
    throw new Error(
      `${src}的浏览器是 "${expected}"，但没连上。Agent 处理顺序：` +
      `(1) 先用系统命令打开 ${expected}（按平台选择，如 macOS 的 open -a），稍等后重试请求；` +
      `(2) 若仍失败，说明远程调试开关没启用 —— 告知用户在地址栏访问 ${expected}://inspect/#remote-debugging 勾选 "Allow remote debugging for this browser instance"。`
    );
  }
  // 已 pin 过浏览器（如首次连上 edge 后 edge 退出）：拒绝任何 fallback
  if (pinnedBrowserId) {
    throw new Error(
      `本次连接的浏览器是 ${pinnedBrowserId}，但现在没连上。Agent 处理顺序：` +
      `(1) 先用系统命令打开 ${pinnedBrowserId}（按平台选择），稍等后重试请求；` +
      `(2) 若仍失败，告知用户在地址栏访问 ${pinnedBrowserId}://inspect/#remote-debugging 重新勾选允许。` +
      `若想换成其他浏览器，请先在终端运行 pkill -f cdp-proxy.mjs 重置。`
    );
  }
  // 仅在「从未成功连接 + 无偏好/override」时允许固定端口兜底（手动 --remote-debugging-port 启动场景）
  const fallbackPort = await findFallbackPort();
  if (fallbackPort !== null) {
    connectedBrowser = { id: 'unknown', label: '未知（通过手动调试端口连接）', source: 'fallback' };
    console.log(`[CDP Proxy] 通过手动调试端口连接: ${fallbackPort}`);
    return { port: fallbackPort, wsPath: null };
  }
  return null;
}

function getWebSocketUrl(port, wsPath) {
  if (wsPath) return `ws://127.0.0.1:${port}${wsPath}`;
  return `ws://127.0.0.1:${port}/devtools/browser`;
}

// --- WebSocket 连接管理 ---
let chromePort = null;
let chromeWsPath = null;

let connectingPromise = null;
async function connect() {
  if (ws && (ws.readyState === WS.OPEN || ws.readyState === 1)) return;
  if (connectingPromise) return connectingPromise;  // 复用进行中的连接

  if (!chromePort) {
    const discovered = await discoverChromePort();
    if (!discovered) {
      throw new Error(
        'Chrome 未开启远程调试端口。请用以下方式启动 Chrome：\n' +
        '  macOS: /Applications/Google\\ Chrome.app/Contents/MacOS/Google\\ Chrome --remote-debugging-port=9222\n' +
        '  Linux: google-chrome --remote-debugging-port=9222\n' +
        '  或在 chrome://flags 中搜索 "remote debugging" 并启用'
      );
    }
    chromePort = discovered.port;
    chromeWsPath = discovered.wsPath;
  }

  const wsUrl = getWebSocketUrl(chromePort, chromeWsPath);
  if (!wsUrl) throw new Error('无法获取 Chrome WebSocket URL');

  return connectingPromise = new Promise((resolve, reject) => {
    ws = new WS(wsUrl);

    const onOpen = () => {
      cleanup();
      connectingPromise = null;
      console.log(`[CDP Proxy] 已连接浏览器 (端口 ${chromePort})`);
      resolve();
    };
    const onError = (e) => {
      cleanup();
      connectingPromise = null;
      ws = null;
      chromePort = null;
      chromeWsPath = null;
      const msg = e.message || e.error?.message || '连接失败';
      console.error('[CDP Proxy] 连接错误:', msg, '（端口缓存已清除，下次将重新发现）');
      reject(new Error(msg));
    };
    const onClose = () => {
      console.log('[CDP Proxy] 连接断开');
      ws = null;
      chromePort = null; // 重置端口缓存，下次连接重新发现
      chromeWsPath = null;
      sessions.clear();
      managedTabs.clear();
    };
    const onMessage = (evt) => {
      const data = typeof evt === 'string' ? evt : (evt.data || evt);
      const msg = JSON.parse(typeof data === 'string' ? data : data.toString());

      if (msg.method === 'Target.attachedToTarget') {
        const { sessionId, targetInfo } = msg.params;
        sessions.set(targetInfo.targetId, sessionId);
      }
      // 拦截页面对 Chrome 调试端口的探测请求（反风控）
      if (msg.method === 'Fetch.requestPaused') {
        const { requestId, sessionId: sid } = msg.params;
        sendCDP('Fetch.failRequest', { requestId, errorReason: 'ConnectionRefused' }, sid).catch(() => {});
      }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, timer } = pending.get(msg.id);
        clearTimeout(timer);
        pending.delete(msg.id);
        resolve(msg);
      }
    };

    function cleanup() {
      ws.removeEventListener?.('open', onOpen);
      ws.removeEventListener?.('error', onError);
    }

    // 兼容 Node 原生 WebSocket 和 ws 模块的事件 API
    if (ws.on) {
      ws.on('open', onOpen);
      ws.on('error', onError);
      ws.on('close', onClose);
      ws.on('message', onMessage);
    } else {
      ws.addEventListener('open', onOpen);
      ws.addEventListener('error', onError);
      ws.addEventListener('close', onClose);
      ws.addEventListener('message', onMessage);
    }
  });
}

function sendCDP(method, params = {}, sessionId = null) {
  return new Promise((resolve, reject) => {
    if (!ws || (ws.readyState !== WS.OPEN && ws.readyState !== 1)) {
      return reject(new Error('WebSocket 未连接'));
    }
    const id = ++cmdId;
    const msg = { id, method, params };
    if (sessionId) msg.sessionId = sessionId;
    const timer = setTimeout(() => {
      pending.delete(id);
      reject(new Error('CDP 命令超时: ' + method));
    }, 30000);
    pending.set(id, { resolve, timer });
    ws.send(JSON.stringify(msg));
  });
}

// 已启用端口拦截的 session 集合（避免重复启用）
const portGuardedSessions = new Set();

// --- 按平台限速 + 风控熔断 ---
// 所有 Agent 和子代理共用这个代理，用的是用户本人的各平台账号。2026-11 几个子代理并行搜小红书，叠加到每分钟 20 多页，主号被警告，
// 所以在这里按平台统一排队：同一平台所有 Agent 共用一份额度，不同平台互不排队。熔断写 ~/.agent-chrome/cooldown/<name>.json，
// 代理重启和涨粉榜日报（自己起浏览器）都认。数字来自社区经验和本机浏览记录，是估计值。
// gap：相邻两次打开 / 点击 / 后退的间隔（秒）；perHour：滚动一小时上限；block：落到这些网址（host+path+query）就熔断 hours 小时；
// reject：打开前就拒绝的链接形态；probe：网址不变时查验证码的页面 JS；scroll：滚动最小间隔（秒）；openOnly：只限打开，点结果不算
const SITES = [
  { name: 'xhs', label: '小红书', host: /(^|\.)(xiaohongshu|xhslink)\.com$/, gap: [8, 20], perHour: 30, hours: 24, scroll: 2,
    block: /xiaohongshu\.com\/(404\/sec_|website-login\/(captcha|error))/,
    reject: [(u) => /^\/(explore|discovery\/item)\/\w+/.test(u.pathname) && !u.searchParams.get('xsec_token'),
      '小红书笔记链接要带 xsec_token（从搜索结果或主页里拿），不带会落到安全 404，被当成异常访问'] },
  // 2026-11 起 X 批量封用 Cookie 做只读自动化的号（twscrape#384，被封的节奏约 15 分钟 15 次）
  { name: 'x', label: 'X', host: /(^|\.)(x|twitter)\.com$/, gap: [45, 75], perHour: 20, hours: 24, scroll: 2,
    block: /^(\w+\.)?(x|twitter)\.com\/account\/(access|suspended)/ },
  // zp/security.html 是令牌刷新，一两秒自动回原页，不算
  { name: 'boss', label: 'BOSS直聘', host: /(^|\.)zhipin\.com$/, gap: [30, 60], perHour: 40, hours: 24, scroll: 2,
    block: /zhipin\.com\/web\/(passport\/(zp|cm)\/(403|verify)\.html|common\/(403|nonsupport)\.html|user\/safe\/verify|passport\/cm\/security(-check)?\.html)/ },
  { name: 'zhihu', label: '知乎', host: /(^|\.)zhihu\.com$/, gap: [8, 15], perHour: 40, hours: 24, scroll: 2,
    block: /zhihu\.com\/account\/unhuman/ },
  { name: 'weibo', label: '微博', host: /(^|\.)(weibo\.com|weibo\.cn|t\.cn)$/, gap: [8, 15], perHour: 60, hours: 24, scroll: 2,
    block: /weibo\.(com|cn)\/(unfreeze|sorry\?(userblock|accessdeny))|verifybmobile/ },
  // 抖音的验证码在 iframe 里，网址不变
  { name: 'douyin', label: '抖音', host: /(^|\.)(douyin|iesdouyin)\.com$/, gap: [10, 20], perHour: 40, hours: 6, scroll: 2,
    probe: `[...document.querySelectorAll('iframe')].some((f) => /verifycenter\\/captcha|verify\\.zijieapi\\.com\\/captcha/.test(f.src) && !/nocaptcha/.test(f.src))` },
  // 数字 userId 的主页必弹验证码，用快手号或 eid 打开
  { name: 'kuaishou', label: '快手', host: /(^|\.)kuaishou\.(com|cn)$/, gap: [8, 15], perHour: 40, hours: 2,
    block: /^captcha\.zt\.kuaishou\.com\//,
    reject: [(u) => /^\/(profile|fw\/user)\/\d+\/?$/.test(u.pathname), '快手按数字 userId 打开主页必弹验证码，改用快手号或 eid（3x 开头）打开'] },
  // 以下只会出 IP 级验证码，不连累账号：放宽，只为不白烧搜索
  { name: 'baidu', label: '百度', host: /^(www|m|wappass)\.baidu\.com$/, gap: [4, 8], perHour: 100, hours: 1, openOnly: true,
    block: /^wappass\.baidu\.com\/static\/captcha\// },
  { name: 'sogou', label: '搜狗', host: /^(www|weixin)\.sogou\.com$/, gap: [8, 15], perHour: 60, hours: 1, openOnly: true,
    block: /sogou\.com\/(antispider|captcha)\// },
  // Bing 限流时同一网址直接回 400，Agent 会当成没结果；本机数据 5 分钟 25 次以内不出
  { name: 'bing', label: 'Bing', host: /^(www|cn)\.bing\.com$/, gap: [6, 12], perHour: 240, openOnly: true },
];
const COOLDOWN_DIR = path.join(os.homedir(), '.agent-chrome', 'cooldown');
const MAX_WAITING = 3;
const siteState = new Map();
const sleep = (ms) => new Promise((r) => setTimeout(r, Math.max(0, ms)));

function siteOf(url) {
  let u;
  try { u = new URL(url); } catch { return null; }
  const site = SITES.find((s) => s.host.test(u.hostname));
  return site ? { site, u, where: u.hostname + u.pathname + u.search } : null;
}

function state(site) {
  if (!siteState.has(site.name)) siteState.set(site.name, { times: [], last: 0, waiting: 0, chain: Promise.resolve(), lastScroll: 0 });
  return siteState.get(site.name);
}

function mark(site) {
  const st = state(site);
  st.last = Date.now();
  st.times.push(st.last);
}

function cooldown(site) {
  try { const s = JSON.parse(fs.readFileSync(path.join(COOLDOWN_DIR, `${site.name}.json`), 'utf8')); return s.until > Date.now() ? s : null; } catch { return null; }
}

function trip(site, reason) {
  if (!site.hours || cooldown(site)) return;
  fs.mkdirSync(COOLDOWN_DIR, { recursive: true });
  fs.writeFileSync(path.join(COOLDOWN_DIR, `${site.name}.json`), JSON.stringify({ until: Date.now() + site.hours * 3600_000, reason, at: new Date().toISOString() }));
  console.error(`[CDP Proxy] ${site.label}触发风控（${reason}），${site.hours} 小时内拒绝${site.label}操作`);
}

async function tabUrl(targetId) {
  try { return (await sendCDP('Target.getTargetInfo', { targetId })).result?.targetInfo?.url || ''; } catch { return ''; }
}

// 页面落地后查风控：先看网址，网址不变的平台再跑 probe
async function siteWatch(targetId, url) {
  const m = siteOf(url ?? await tabUrl(targetId));
  if (!m?.site.hours) return;
  if (m.site.block?.test(m.where)) return trip(m.site, `${m.u.pathname} ${m.u.searchParams.get('error_msg') || ''}`.trim());
  if (!m.site.probe) return;
  // 验证码 iframe 是页面加载完后才插进来的，过几秒在后台查，不让调用方等
  setTimeout(async () => {
    try {
      const r = await sendCDP('Runtime.evaluate', { expression: m.site.probe, returnByValue: true }, await ensureSession(targetId));
      if (r.result?.result?.value) trip(m.site, '页面弹了验证码');
    } catch { /* 标签页已关或在跳转 */ }
  }, 4000);
}

// 点击、eval 之后页面跳到了别处（站内搜索、location.href、点搜索结果）：在后台等它落地再查风控，不让调用方等；
// 跳得慢没赶上的，下一次操作这个标签页时 siteAllow 会按当时的网址再查。
// 点击已在 siteAllow 里计过额度；eval 跳页、或落到了另一个平台，记到落地平台头上
async function siteAfter(targetId, before, count = false) {
  const from = siteOf(before);
  if (!from) return;
  await sleep(3000);
  const after = await tabUrl(targetId);
  const to = siteOf(after);
  if (after === before || !to) return;
  if (count || to.site !== from.site) mark(to.site);
  await siteWatch(targetId, after);
}

// mode：open = 打开链接，act = 点击 / 后退，scroll = 滚动，read = eval。
// 返回 true 可以继续；否则已经写好响应（或调用方已断开）
async function siteAllow(res, url, mode) {
  const m = siteOf(url);
  if (!m) return true;
  const { site, u } = m;
  const fail = (status, error) => { res.statusCode = status; res.end(JSON.stringify({ error })); return false; };
  if (site.block?.test(m.where)) trip(site, u.pathname); // 子代理自己点开的新标签页落到了风控页
  const cd = cooldown(site);
  if (cd) return fail(423, `${site.label}触发过风控（${cd.reason}），${new Date(cd.until).toLocaleString('zh-CN')} 之前不要再访问，也不要换日常 Chrome、9222 或 curl 绕开；需要${site.label}内容就告诉用户`);
  const st = state(site);
  if (mode === 'scroll' && site.scroll) {
    const wait = st.lastScroll + site.scroll * 1000 * (1 + Math.random()) - Date.now();
    st.lastScroll = Date.now() + Math.max(0, wait);
    await sleep(wait);
  }
  if (mode === 'read' || mode === 'scroll' || (mode === 'act' && site.openOnly)) return true;
  if (mode === 'open' && site.reject?.[0](u)) return fail(400, site.reject[1]);
  const now = Date.now();
  while (st.times.length && now - st.times[0] > 3600_000) st.times.shift();
  if (st.times.length + st.waiting >= site.perHour) {
    return fail(429, `${site.label}本小时 ${site.perHour} 次操作额度已用完（所有 Agent 共用），换别的来源，或 ${Math.ceil((st.times[0] + 3600_000 - now) / 60_000)} 分钟后再试`);
  }
  if (st.waiting >= MAX_WAITING) return fail(429, `已有几个${site.label}操作在排队（所有 Agent 共用一个队列），稍后再试；多子代理任务按平台分工，一个平台只让一个子代理访问`);

  let gone = false;
  res.once('close', () => { gone = true; });
  st.waiting++;
  const prev = st.chain;
  let release;
  st.chain = new Promise((r) => { release = r; });
  try {
    await prev;
    await sleep(st.last + (site.gap[0] + Math.random() * (site.gap[1] - site.gap[0])) * 1000 - Date.now());
  } finally {
    st.waiting--;
  }
  if (gone) { release(); return false; }
  mark(site);
  release();
  return cooldown(site) ? siteAllow(res, url, 'read') : true;
}

async function ensureSession(targetId) {
  if (sessions.has(targetId)) return sessions.get(targetId);
  const resp = await sendCDP('Target.attachToTarget', { targetId, flatten: true });
  if (resp.result?.sessionId) {
    const sid = resp.result.sessionId;
    sessions.set(targetId, sid);
    // 启用调试端口探测拦截
    await enablePortGuard(sid);
    return sid;
  }
  throw new Error('attach 失败: ' + JSON.stringify(resp.error));
}

// 拦截页面对 Chrome 调试端口的探测（反风控）
// 只拦截 127.0.0.1:{chromePort} 的请求，不影响其他任何本地服务
async function enablePortGuard(sessionId) {
  if (!chromePort || portGuardedSessions.has(sessionId)) return;
  try {
    await sendCDP('Fetch.enable', {
      patterns: [
        { urlPattern: `http://127.0.0.1:${chromePort}/*`, requestStage: 'Request' },
        { urlPattern: `http://localhost:${chromePort}/*`, requestStage: 'Request' },
      ]
    }, sessionId);
    portGuardedSessions.add(sessionId);
  } catch { /* Fetch 域启用失败不影响主流程 */ }
}

// --- 闲置 Tab 自动清理 ---
function touchTab(targetId) {
  const entry = managedTabs.get(targetId);
  if (entry) entry.lastAccessed = Date.now();
}

async function cleanupIdleTabs() {
  if (!ws || (ws.readyState !== WS.OPEN && ws.readyState !== 1)) return;
  const now = Date.now();
  for (const [targetId, info] of managedTabs) {
    if (now - info.lastAccessed < TAB_IDLE_TIMEOUT) continue;
    try { await sendCDP('Target.closeTarget', { targetId }); } catch { /* tab may already be closed */ }
    sessions.delete(targetId);
    managedTabs.delete(targetId);
    console.log(`[CDP Proxy] Auto-closed idle tab: ${targetId}`);
  }
}

async function closeAllManagedTabs() {
  if (!ws || (ws.readyState !== WS.OPEN && ws.readyState !== 1)) return;
  const targets = [...managedTabs.keys()];
  for (const targetId of targets) {
    try { await sendCDP('Target.closeTarget', { targetId }); } catch { /* ignore */ }
    sessions.delete(targetId);
    managedTabs.delete(targetId);
  }
  if (targets.length) console.log(`[CDP Proxy] Shutdown: closed ${targets.length} managed tab(s)`);
}

// --- 等待页面加载 ---
async function waitForLoad(sessionId, timeoutMs = 15000) {
  // 启用 Page 域
  await sendCDP('Page.enable', {}, sessionId);

  return new Promise((resolve) => {
    let resolved = false;
    const done = (result) => {
      if (resolved) return;
      resolved = true;
      clearTimeout(timer);
      clearInterval(checkInterval);
      resolve(result);
    };

    const timer = setTimeout(() => done('timeout'), timeoutMs);
    const checkInterval = setInterval(async () => {
      try {
        const resp = await sendCDP('Runtime.evaluate', {
          expression: 'document.readyState',
          returnByValue: true,
        }, sessionId);
        if (resp.result?.result?.value === 'complete') {
          done('complete');
        }
      } catch { /* 忽略 */ }
    }, 500);
  });
}

// --- 读取 POST body ---
async function readBody(req) {
  let body = '';
  for await (const chunk of req) body += chunk;
  return body;
}

// --- HTTP API ---
const server = http.createServer(async (req, res) => {
  // 代理没有认证，/eval 能在带登录态的浏览器里跑任意 JS。浏览器里的网页发来的请求带 Origin
  // 或 Sec-Fetch-Site（none 是用户自己在地址栏打开），curl 和 node 脚本都不带，按这两个头拒掉网页来源
  const site = req.headers['sec-fetch-site'];
  if (req.headers.origin !== undefined || (site && site !== 'none')) {
    res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8' });
    res.end(JSON.stringify({ error: '拒绝来自网页的请求' }));
    return;
  }
  const parsed = new URL(req.url, `http://localhost:${PORT}`);
  const pathname = parsed.pathname;
  const q = Object.fromEntries(parsed.searchParams);
  if (q.target) touchTab(q.target);

  res.setHeader('Content-Type', 'application/json; charset=utf-8');

  try {
    // /health 不需要连接浏览器
    if (pathname === '/health') {
      const connected = ws && (ws.readyState === WS.OPEN || ws.readyState === 1);
      res.end(JSON.stringify({
        status: 'ok',
        connected,
        browser: connectedBrowser,
        sessions: sessions.size,
        managedTabs: managedTabs.size,
        chromePort,
      }));
      return;
    }

    await connect();

    // GET /targets - 列出所有页面
    if (pathname === '/targets') {
      const resp = await sendCDP('Target.getTargets');
      const pages = resp.result.targetInfos.filter(t => t.type === 'page');
      res.end(JSON.stringify(pages, null, 2));
    }

    // POST /new (body=URL) - 创建新后台 tab
    else if (pathname === '/new') {
      if (req.method !== 'POST') {
        res.statusCode = 400;
        res.end(JSON.stringify({
          error: 'v2.5.3 起 /new 改为 POST 传 URL（避免目标 URL 含 query 时被错误切分）',
          migration: 'references/migration-2.5.3.md',
          example: "curl -X POST --data-raw 'https://example.com' http://localhost:3456/new",
        }));
        return;
      }
      const body = (await readBody(req)).trim();
      const targetUrl = body || 'about:blank';
      if (!(await siteAllow(res, targetUrl, 'open'))) return;
      const resp = await sendCDP('Target.createTarget', { url: targetUrl, background: true });
      const targetId = resp.result.targetId;
      managedTabs.set(targetId, { lastAccessed: Date.now() });

      // 等待页面加载
      if (targetUrl !== 'about:blank') {
        try {
          const sid = await ensureSession(targetId);
          await waitForLoad(sid);
        } catch { /* 非致命，继续 */ }
        await siteWatch(targetId);
      }

      res.end(JSON.stringify({ targetId }));
    }

    // GET /close?target=xxx - 关闭 tab
    else if (pathname === '/close') {
      const resp = await sendCDP('Target.closeTarget', { targetId: q.target });
      sessions.delete(q.target);
      managedTabs.delete(q.target);
      res.end(JSON.stringify(resp.result));
    }

    // POST /navigate?target=xxx (body=URL) - 导航（自动等待加载）
    else if (pathname === '/navigate') {
      if (req.method !== 'POST') {
        res.statusCode = 400;
        res.end(JSON.stringify({
          error: 'v2.5.3 起 /navigate 改为 POST 传 URL（避免目标 URL 含 query 时被错误切分）',
          migration: 'references/migration-2.5.3.md',
          example: "curl -X POST --data-raw 'https://example.com' 'http://localhost:3456/navigate?target=ID'",
        }));
        return;
      }
      const targetUrl = (await readBody(req)).trim();
      if (!(await siteAllow(res, targetUrl, 'open'))) return;
      const sid = await ensureSession(q.target);
      const resp = await sendCDP('Page.navigate', { url: targetUrl }, sid);

      // 等待页面加载完成
      await waitForLoad(sid);
      await siteWatch(q.target);

      res.end(JSON.stringify(resp.result));
    }

    // GET /back?target=xxx - 后退
    else if (pathname === '/back') {
      if (!(await siteAllow(res, await tabUrl(q.target), 'act'))) return;
      const sid = await ensureSession(q.target);
      await sendCDP('Runtime.evaluate', { expression: 'history.back()' }, sid);
      await waitForLoad(sid);
      await siteWatch(q.target);
      res.end(JSON.stringify({ ok: true }));
    }

    // POST /eval?target=xxx - 执行 JS
    else if (pathname === '/eval') {
      const before = await tabUrl(q.target);
      if (!(await siteAllow(res, before, 'read'))) return;
      const sid = await ensureSession(q.target);
      const body = await readBody(req);
      const expr = body || q.expr || 'document.title';
      const resp = await sendCDP('Runtime.evaluate', {
        expression: expr,
        returnByValue: true,
        awaitPromise: true,
      }, sid);
      siteAfter(q.target, before, true).catch(() => {});
      if (resp.result?.result?.value !== undefined) {
        res.end(JSON.stringify({ value: resp.result.result.value }));
      } else if (resp.result?.exceptionDetails) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: resp.result.exceptionDetails.text }));
      } else {
        res.end(JSON.stringify(resp.result));
      }
    }

    // POST /click?target=xxx - 点击（body 为 CSS 选择器）
    // POST /click?target=xxx — JS 层面点击（简单快速，覆盖大多数场景）
    else if (pathname === '/click') {
      const before = await tabUrl(q.target);
      if (!(await siteAllow(res, before, 'act'))) return;
      const sid = await ensureSession(q.target);
      const selector = await readBody(req);
      if (!selector) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'POST body 需要 CSS 选择器' }));
        return;
      }
      const selectorJson = JSON.stringify(selector);
      const js = `(() => {
        const el = document.querySelector(${selectorJson});
        if (!el) return { error: '未找到元素: ' + ${selectorJson} };
        el.scrollIntoView({ block: 'center' });
        el.click();
        return { clicked: true, tag: el.tagName, text: (el.textContent || '').slice(0, 100) };
      })()`;
      const resp = await sendCDP('Runtime.evaluate', {
        expression: js,
        returnByValue: true,
        awaitPromise: true,
      }, sid);
      siteAfter(q.target, before).catch(() => {});
      if (resp.result?.result?.value) {
        const val = resp.result.result.value;
        if (val.error) {
          res.statusCode = 400;
          res.end(JSON.stringify(val));
        } else {
          res.end(JSON.stringify(val));
        }
      } else {
        res.end(JSON.stringify(resp.result));
      }
    }

    // POST /clickAt?target=xxx — CDP 浏览器级真实鼠标点击（算用户手势，能触发文件对话框、绕过反自动化检测）
    else if (pathname === '/clickAt') {
      const before = await tabUrl(q.target);
      if (!(await siteAllow(res, before, 'act'))) return;
      const sid = await ensureSession(q.target);
      const selector = await readBody(req);
      if (!selector) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: 'POST body 需要 CSS 选择器' }));
        return;
      }
      const selectorJson = JSON.stringify(selector);
      const js = `(() => {
        const el = document.querySelector(${selectorJson});
        if (!el) return { error: '未找到元素: ' + ${selectorJson} };
        el.scrollIntoView({ block: 'center' });
        const rect = el.getBoundingClientRect();
        return { x: rect.x + rect.width / 2, y: rect.y + rect.height / 2, tag: el.tagName, text: (el.textContent || '').slice(0, 100) };
      })()`;
      const coordResp = await sendCDP('Runtime.evaluate', {
        expression: js,
        returnByValue: true,
        awaitPromise: true,
      }, sid);
      const coord = coordResp.result?.result?.value;
      if (!coord || coord.error) {
        res.statusCode = 400;
        res.end(JSON.stringify(coord || coordResp.result));
        return;
      }
      await sendCDP('Input.dispatchMouseEvent', {
        type: 'mousePressed', x: coord.x, y: coord.y, button: 'left', clickCount: 1
      }, sid);
      await sendCDP('Input.dispatchMouseEvent', {
        type: 'mouseReleased', x: coord.x, y: coord.y, button: 'left', clickCount: 1
      }, sid);
      siteAfter(q.target, before).catch(() => {});
      res.end(JSON.stringify({ clicked: true, x: coord.x, y: coord.y, tag: coord.tag, text: coord.text }));
    }

    // POST /setFiles?target=xxx — 给 file input 设置本地文件（绕过文件对话框）
    // body: JSON { "selector": "input[type=file]", "files": ["/path/to/file1.png", "/path/to/file2.png"] }
    else if (pathname === '/setFiles') {
      const sid = await ensureSession(q.target);
      const body = JSON.parse(await readBody(req));
      if (!body.selector || !body.files) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: '需要 selector 和 files 字段' }));
        return;
      }
      // 获取 DOM 节点
      await sendCDP('DOM.enable', {}, sid);
      const doc = await sendCDP('DOM.getDocument', {}, sid);
      const node = await sendCDP('DOM.querySelector', {
        nodeId: doc.result.root.nodeId,
        selector: body.selector
      }, sid);
      if (!node.result?.nodeId) {
        res.statusCode = 400;
        res.end(JSON.stringify({ error: '未找到元素: ' + body.selector }));
        return;
      }
      // 设置文件
      await sendCDP('DOM.setFileInputFiles', {
        nodeId: node.result.nodeId,
        files: body.files
      }, sid);
      res.end(JSON.stringify({ success: true, files: body.files.length }));
    }

    // GET /scroll?target=xxx&y=3000 - 滚动
    else if (pathname === '/scroll') {
      if (!(await siteAllow(res, await tabUrl(q.target), 'scroll'))) return;
      const sid = await ensureSession(q.target);
      const y = parseInt(q.y || '3000');
      const direction = q.direction || 'down'; // down | up | top | bottom
      let js;
      if (direction === 'top') {
        js = 'window.scrollTo(0, 0); "scrolled to top"';
      } else if (direction === 'bottom') {
        js = 'window.scrollTo(0, document.body.scrollHeight); "scrolled to bottom"';
      } else if (direction === 'up') {
        js = `window.scrollBy(0, -${Math.abs(y)}); "scrolled up ${Math.abs(y)}px"`;
      } else {
        js = `window.scrollBy(0, ${Math.abs(y)}); "scrolled down ${Math.abs(y)}px"`;
      }
      const resp = await sendCDP('Runtime.evaluate', {
        expression: js,
        returnByValue: true,
      }, sid);
      // 等待懒加载触发
      await new Promise(r => setTimeout(r, 800));
      res.end(JSON.stringify({ value: resp.result?.result?.value }));
    }

    // GET /screenshot?target=xxx&file=/tmp/x.png - 截图
    else if (pathname === '/screenshot') {
      const sid = await ensureSession(q.target);
      const format = q.format || 'png';
      const resp = await sendCDP('Page.captureScreenshot', {
        format,
        quality: format === 'jpeg' ? 80 : undefined,
      }, sid);
      if (q.file) {
        fs.writeFileSync(q.file, Buffer.from(resp.result.data, 'base64'));
        res.end(JSON.stringify({ saved: q.file }));
      } else {
        res.setHeader('Content-Type', 'image/' + format);
        res.end(Buffer.from(resp.result.data, 'base64'));
      }
    }

    // GET /info?target=xxx - 获取页面信息
    else if (pathname === '/info') {
      const sid = await ensureSession(q.target);
      const resp = await sendCDP('Runtime.evaluate', {
        expression: 'JSON.stringify({title: document.title, url: location.href, ready: document.readyState})',
        returnByValue: true,
      }, sid);
      res.end(resp.result?.result?.value || '{}');
    }

    else {
      res.statusCode = 404;
      res.end(JSON.stringify({
        error: '未知端点',
        endpoints: {
          '/health': 'GET - 健康检查',
          '/targets': 'GET - 列出所有页面 tab',
          '/new': 'POST body=URL - 创建新后台 tab（自动等待加载）',
          '/close?target=': 'GET - 关闭 tab',
          '/navigate?target=': 'POST body=URL - 导航（自动等待加载）',
          '/back?target=': 'GET - 后退',
          '/info?target=': 'GET - 页面标题/URL/状态',
          '/eval?target=': 'POST body=JS表达式 - 执行 JS',
          '/click?target=': 'POST body=CSS选择器 - 点击元素',
          '/scroll?target=&y=&direction=': 'GET - 滚动页面',
          '/screenshot?target=&file=': 'GET - 截图',
        },
      }));
    }
  } catch (e) {
    res.statusCode = 500;
    res.end(JSON.stringify({ error: e.message }));
  }
});

// 检查端口是否被占用
function checkPortAvailable(port) {
  return new Promise((resolve) => {
    const s = net.createServer();
    s.once('error', () => resolve(false));
    s.once('listening', () => { s.close(); resolve(true); });
    s.listen(port, '127.0.0.1');
  });
}

async function main() {
  // 检查是否已有 proxy 在运行
  const available = await checkPortAvailable(PORT);
  if (!available) {
    // 验证已有实例是否健康
    try {
      const ok = await new Promise((resolve) => {
        http.get(`http://127.0.0.1:${PORT}/health`, { timeout: 2000 }, (res) => {
          let d = '';
          res.on('data', c => d += c);
          res.on('end', () => resolve(d.includes('"ok"')));
        }).on('error', () => resolve(false));
      });
      if (ok) {
        console.log(`[CDP Proxy] 已有实例运行在端口 ${PORT}，退出`);
        process.exit(0);
      }
    } catch { /* 端口占用但非 proxy，继续报错 */ }
    console.error(`[CDP Proxy] 端口 ${PORT} 已被占用`);
    process.exit(1);
  }

  server.listen(PORT, '127.0.0.1', () => {
    console.log(`[CDP Proxy] 运行在 http://localhost:${PORT}`);
    // 启动时尝试连接 Chrome（非阻塞）
    connect().catch(e => console.error('[CDP Proxy] 初始连接失败:', e.message, '（将在首次请求时重试）'));
  });

  // 定时清理闲置 tab
  const cleanupTimer = setInterval(cleanupIdleTabs, CLEANUP_INTERVAL);
  cleanupTimer.unref();

  const shutdown = async (sig) => {
    console.log(`[CDP Proxy] ${sig}, cleaning up...`);
    clearInterval(cleanupTimer);
    await closeAllManagedTabs();
    process.exit(0);
  };
  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

// 防止未捕获异常导致进程崩溃
process.on('uncaughtException', (e) => {
  console.error('[CDP Proxy] 未捕获异常:', e.message);
});
process.on('unhandledRejection', (e) => {
  console.error('[CDP Proxy] 未处理拒绝:', e?.message || e);
});

main();
