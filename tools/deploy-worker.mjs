// 用 Cloudflare REST API 直接部署 worker/worker.js，不需要 wrangler。
//
//   CF_TOKEN=... node tools/deploy-worker.mjs
//
// 需要的环境变量：
//   CF_TOKEN        必填，Cloudflare API 令牌（Workers Scripts:Edit + Workers KV Storage:Edit）
//   CF_ACCOUNT      必填，账户 ID（dashboard 右侧栏 / API 能列出 accounts 就用第一项）
//   KEEPER_TOKEN    必填，Worker 自己的 ?token= 口令，随便起一串随机值
//   SCRIPT_NAME     选填，默认 instabox-keepalive
//   ACCOUNTS_FILE   选填，默认 worker/accounts.local.json（含真实 key，已被 .gitignore 排除）
//   KV_NAME         选填，默认 <SCRIPT_NAME>-log；设为空字符串则不绑 KV（/log 会为空）
//   CRON            选填，默认 */5 * * * *
//
// accounts.local.json 格式（每个账号一把 key，编号顺序即 Worker 里的 INSTABOX_API_KEY / _2 / _3…）：
//   [
//     { "name": "acct-1", "key": "ibk_xxx" },
//     { "name": "acct-2", "key": "ibk_yyy" }
//   ]
//
// key 也可以写 "keyFile": "~/.ssh/hosts/somewhere/api-key.txt"，脚本会去读文件。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const CF_TOKEN = process.env.CF_TOKEN;
const CF_ACCOUNT = process.env.CF_ACCOUNT;
const KEEPER_TOKEN = process.env.KEEPER_TOKEN;
const SCRIPT = process.env.SCRIPT_NAME || "instabox-keepalive";
const CRON = process.env.CRON || "*/5 * * * *";
const KV_NAME = process.env.KV_NAME === undefined ? `${SCRIPT}-log` : process.env.KV_NAME;

if (!CF_TOKEN || !CF_ACCOUNT || !KEEPER_TOKEN) {
  console.error("缺必填环境变量：CF_TOKEN / CF_ACCOUNT / KEEPER_TOKEN");
  process.exit(2);
}

const ROOT = path.resolve(new URL("..", import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1"));
const CODE_PATH = path.join(ROOT, "worker", "worker.js");
const ACCOUNTS_PATH = process.env.ACCOUNTS_FILE
  ? path.resolve(process.env.ACCOUNTS_FILE)
  : path.join(ROOT, "worker", "accounts.local.json");

const API = `https://api.cloudflare.com/client/v4/accounts/${CF_ACCOUNT}`;
const H = { Authorization: `Bearer ${CF_TOKEN}` };
const SCRIPT_API = `${API}/workers/scripts/${SCRIPT}`;

const expandHome = (p) => (p.startsWith("~") ? path.join(os.homedir(), p.slice(1)) : p);

async function jfetch(url, opts) {
  const res = await fetch(url, opts);
  const text = await res.text();
  let json;
  try {
    json = JSON.parse(text);
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json };
}

// ---- 读账号 key ----
if (!fs.existsSync(ACCOUNTS_PATH)) {
  console.error(`找不到 ${ACCOUNTS_PATH}，先按文件顶部注释建一个（别提交进 git）`);
  process.exit(2);
}
const accounts = JSON.parse(fs.readFileSync(ACCOUNTS_PATH, "utf8"));
if (!Array.isArray(accounts) || accounts.length === 0) {
  console.error(`${ACCOUNTS_PATH} 应该是一个非空数组`);
  process.exit(2);
}

const keys = accounts.map((a, i) => {
  let key = a.key;
  if (!key && a.keyFile) key = fs.readFileSync(expandHome(a.keyFile), "utf8").trim();
  if (!key) {
    console.error(`第 ${i + 1} 个账号（${a.name || "?"}）既没有 key 也没有 keyFile`);
    process.exit(2);
  }
  return { name: a.name || `account-${i + 1}`, key };
});

// ---- KV（可选，/log 用） ----
let kvId = null;
if (KV_NAME) {
  const list = await jfetch(`${API}/storage/kv/namespaces?per_page=100`, { headers: H });
  const found = (list.json.result || []).find((n) => n.title === KV_NAME);
  if (found) {
    kvId = found.id;
  } else {
    const made = await jfetch(`${API}/storage/kv/namespaces`, {
      method: "POST",
      headers: { ...H, "Content-Type": "application/json" },
      body: JSON.stringify({ title: KV_NAME }),
    });
    if (made.json.success) kvId = made.json.result.id;
    else console.warn("KV 创建失败，/log 将不可用：", made.status, JSON.stringify(made.json).slice(0, 200));
  }
  console.log(`KV ${KV_NAME} -> ${kvId || "(未绑定)"}`);
}

// ---- bindings ----
const bindings = keys.map((k, i) => ({
  type: "secret_text",
  name: i === 0 ? "INSTABOX_API_KEY" : `INSTABOX_API_KEY_${i + 1}`,
  text: k.key,
}));
bindings.push({ type: "secret_text", name: "TOKEN", text: KEEPER_TOKEN });
if (kvId) bindings.push({ type: "kv_namespace", name: "LOG", namespace_id: kvId });

// 非密钥变量：留空 INSTABOX_MACHINE = 保活该 key 名下所有机器
bindings.push({ type: "plain_text", name: "INSTABOX_MACHINE", text: "" });
bindings.push({ type: "plain_text", name: "INSTABOX_AUTO_RESUME", text: "1" });
bindings.push({ type: "plain_text", name: "INSTABOX_LOG_MODE", text: "hourly" });
// 固定呼吸钟点（本地时间）。间隔必须 < 8 小时，否则会撞平台 480 分钟上限。
bindings.push({ type: "plain_text", name: "INSTABOX_CYCLE_TZ", text: "Asia/Shanghai" });
bindings.push({ type: "plain_text", name: "INSTABOX_CYCLE_AT", text: "02:00,06:00,12:30,18:30" });
// 每轮 cron 只轮转一台，窗口要 > 机器数 × cron 间隔（6 台 × 5 分钟 = 30，留 40）
bindings.push({ type: "plain_text", name: "INSTABOX_CYCLE_WINDOW_MIN", text: "40" });
// 兜底：剩这么多分钟就主动轮转。worker.js 里加了「只在 maxRun>=480 时生效」的条件，
// 所以不会在 120/240/360 档提前呼吸（详见 docs/keeper-multi-machine.md）
bindings.push({ type: "plain_text", name: "INSTABOX_CYCLE_MARGIN_MIN", text: "20" });

// ---- 上传脚本 ----
const code = fs.readFileSync(CODE_PATH, "utf8");
const metadata = { main_module: "worker.js", compatibility_date: "2026-11-01", bindings };
const form = new FormData();
form.append("metadata", new Blob([JSON.stringify(metadata)], { type: "application/json" }));
form.append("worker.js", new Blob([code], { type: "application/javascript+module" }), "worker.js");

const put = await jfetch(SCRIPT_API, { method: "PUT", headers: H, body: form });
console.log(`上传脚本：${put.status}`, put.json.success ? `etag ${put.json.result?.etag?.slice(0, 12)}` : JSON.stringify(put.json).slice(0, 300));
if (!put.json.success) process.exit(1);

// ---- cron ----
const sch = await jfetch(`${SCRIPT_API}/schedules`, {
  method: "PUT",
  headers: { ...H, "Content-Type": "application/json" },
  body: JSON.stringify([{ cron: CRON }]),
});
console.log(`cron ${CRON}：${sch.status}`, sch.json.success ? "ok" : JSON.stringify(sch.json).slice(0, 200));

// ---- workers.dev 子域（新脚本默认关着） ----
const sub = await jfetch(`${SCRIPT_API}/subdomain`, {
  method: "POST",
  headers: { ...H, "Content-Type": "application/json" },
  body: JSON.stringify({ enabled: true }),
});
console.log("workers.dev 子域：", sub.status, sub.json.success ? "enabled" : JSON.stringify(sub.json).slice(0, 200));

const host = await jfetch(`${API}/workers/subdomain`, { headers: H });
const zone = host.json?.result?.subdomain;
console.log(`\n完成。账号数 ${keys.length}，address：https://${SCRIPT}.${zone || "<你的子域>"}.workers.dev`);
console.log(`自检：curl "https://${SCRIPT}.${zone || "<子域>"}.workers.dev/status?token=$KEEPER_TOKEN"`);
