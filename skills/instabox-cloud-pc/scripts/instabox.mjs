#!/usr/bin/env node
// instabox 云电脑统一入口 —— 零依赖，任何 agent（DSH / Codex / zcode / Claude Code）都能直接跑。
//
//   node instabox.mjs list                          列出本机发现的所有 instabox 主机
//   node instabox.mjs status                        实时状态（打 instabox API）
//   node instabox.mjs pick --os linux --need 90     挑一台最健康的（离冻结最久）
//   node instabox.mjs exec <alias> -- <cmd>         远程执行（走 ssh）
//   node instabox.mjs push <alias> <local> <remote> 上传
//   node instabox.mjs pull <alias> <remote> <local> 下载
//   node instabox.mjs wake <alias>                  唤醒（suspended/stopped 时）
//   node instabox.mjs sleep <alias>                 主动挂起（不产生冷却）
//   node instabox.mjs ssh <alias>                   打印可直接粘贴的 ssh 命令
//
// 全局参数：--json 输出机器可读 JSON
//
// 发现规则（不读任何硬编码清单）：
//   1. ~/.ssh/config 里 HostName 是 ssh.instabox.sh，或 User 以 ibssh_ 开头的 Host 段
//   2. ~/.ssh/hosts/<目录>/ 下同时存在 machine.json 或 api-key.txt 的目录
//   两路结果按别名合并；凭据按「目录名 = 别名」去找。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";
import { spawn } from "node:child_process";

const HOME = os.homedir();
const SSH_DIR = path.join(HOME, ".ssh");
const HOSTS_DIR = path.join(SSH_DIR, "hosts");
const CONFIG = path.join(SSH_DIR, "config");
const API = "https://api.instabox.sh";

const argv = process.argv.slice(2);
const JSONOUT = argv.includes("--json");
const rest = argv.filter((a) => a !== "--json");
const cmd = rest[0] || "list";

// ---------- 输出 ----------
function emit(obj) {
  if (JSONOUT) {
    process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
    return;
  }
  if (Array.isArray(obj)) {
    printTable(obj);
  } else if (obj && typeof obj === "object" && obj.__text) {
    process.stdout.write(obj.__text + "\n");
  } else {
    process.stdout.write(JSON.stringify(obj, null, 2) + "\n");
  }
}

function printTable(rows) {
  if (!rows.length) {
    process.stdout.write("(没有找到 instabox 主机)\n");
    return;
  }
  const cols = Object.keys(rows[0]);
  const width = {};
  for (const c of cols) {
    width[c] = Math.max(c.length, ...rows.map((r) => String(r[c] ?? "").length));
  }
  const line = (vals) => cols.map((c, i) => String(vals[i] ?? "").padEnd(width[c])).join("  ");
  process.stdout.write(line(cols) + "\n");
  process.stdout.write(cols.map((c) => "-".repeat(width[c])).join("  ") + "\n");
  for (const r of rows) process.stdout.write(line(cols.map((c) => r[c])) + "\n");
}

// ---------- 发现：解析 ~/.ssh/config ----------
function parseSshConfig() {
  const blocks = [];
  let text = "";
  try {
    text = fs.readFileSync(CONFIG, "utf8").replace(/\r\n/g, "\n");
  } catch {
    return blocks;
  }
  let cur = null;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^(\w+)\s+(.*)$/.exec(line);
    if (!m) continue;
    const key = m[1].toLowerCase();
    const val = m[2].trim();
    if (key === "host") {
      if (cur) blocks.push(cur);
      const aliases = val.split(/\s+/).filter(Boolean);
      cur = { aliases, fields: {} };
    } else if (cur) {
      cur.fields[key] = val;
    }
  }
  if (cur) blocks.push(cur);
  return blocks;
}

function isInstaboxBlock(b) {
  const host = (b.fields.hostname || "").toLowerCase();
  const user = b.fields.user || "";
  const knownHosts = b.fields.userknownhostsfile || "";
  return host.includes("instabox") || user.startsWith("ibssh_") || /instabox/i.test(knownHosts);
}

// ---------- 发现：扫描 ~/.ssh/hosts/<dir> ----------
function scanHostDirs() {
  const out = [];
  let dirs = [];
  try {
    dirs = fs.readdirSync(HOSTS_DIR, { withFileTypes: true }).filter((d) => d.isDirectory()).map((d) => d.name);
  } catch {
    return out;
  }
  for (const name of dirs) {
    const dir = path.join(HOSTS_DIR, name);
    const mj = path.join(dir, "machine.json");
    const ak = path.join(dir, "api-key.txt");
    const tk = path.join(dir, "token.txt");
    const hasMachine = fs.existsSync(mj);
    const hasKey = fs.existsSync(ak);
    const hasToken = fs.existsSync(tk);
    if (!hasMachine && !hasKey && !hasToken) continue; // instabox-shared 之类没有凭据的目录会被跳过
    let meta = null;
    if (hasMachine) {
      try {
        meta = JSON.parse(fs.readFileSync(mj, "utf8"));
      } catch {
        meta = null;
      }
    }
    out.push({
      alias: name,
      dir,
      meta,
      apiKeyPath: hasKey ? ak : null,
      tokenPath: hasToken ? tk : null,
    });
  }
  return out;
}

function readKey(dirEntry) {
  if (!dirEntry.apiKeyPath) return null;
  try {
    return fs.readFileSync(dirEntry.apiKeyPath, "utf8").trim();
  } catch {
    return null;
  }
}

// 合并两路发现结果
function discover() {
  const blocks = parseSshConfig().filter(isInstaboxBlock);
  const dirs = scanHostDirs();
  const byAlias = new Map();

  for (const d of dirs) {
    byAlias.set(d.alias, {
      alias: d.alias,
      dir: d.dir,
      name: d.meta?.name || "",
      id: d.meta?.id || "",
      os: d.meta?.os || "",
      template: d.meta?.template || "",
      mode: d.meta?.mode || "",
      hostname: "ssh.instabox.sh",
      user: "",
      port: "",
      apiKey: readKey(d),
    });
  }

  for (const b of blocks) {
    const primary = b.aliases.find((a) => a.toLowerCase().includes("instabox")) || b.aliases[0];
    const hit = byAlias.get(primary);
    const patch = {
      hostname: b.fields.hostname || "",
      user: b.fields.user || "",
      port: b.fields.port || "",
      syn: b.aliases.filter((a) => a !== primary),
    };
    if (hit) Object.assign(hit, patch);
    else
      byAlias.set(primary, {
        alias: primary,
        dir: path.join(HOSTS_DIR, primary),
        name: "",
        id: "",
        os: "",
        template: "",
        mode: "",
        apiKey: null,
        ...patch,
      });
  }

  return [...byAlias.values()].sort((a, b) => a.alias.localeCompare(b.alias));
}

function findHost(alias) {
  const all = discover();
  const hit = all.find((h) => h.alias === alias || (h.syn || []).includes(alias));
  if (!hit) {
    const names = all.map((h) => h.alias).join("、") || "(空)";
    throw new Error(`没有找到主机 "${alias}"。可用：${names}`);
  }
  return hit;
}

// ---------- API ----------
async function api(key, method, apiPath, body) {
  if (!key) throw new Error("这台机器没有 api-key.txt，无法调用 instabox API");
  const headers = { "X-API-Key": key, "User-Agent": "instabox-skill/1.0" };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  if (method !== "GET") headers["Idempotency-Key"] = crypto.randomUUID();
  const res = await fetch(API + apiPath, {
    method,
    headers,
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const text = await res.text();
  let json = null;
  try {
    json = text ? JSON.parse(text) : null;
  } catch {
    json = { raw: text.slice(0, 300) };
  }
  return { status: res.status, json };
}

function minutesLeft(m) {
  if (!m?.runStartedAt || !Number.isInteger(m?.maxRunMinutes)) return null;
  const used = (Date.now() - Date.parse(m.runStartedAt)) / 60000;
  return Math.max(0, Math.round(m.maxRunMinutes - used));
}

// ---------- 子命令 ----------
async function cmdList() {
  const all = discover();
  const rows = all.map((h) => ({
    alias: h.alias,
    name: h.name,
    os: h.os,
    id: h.id || "-",
    "api-key": h.apiKey ? "yes" : "no",
    "ssh-user": h.user ? h.user.slice(0, 14) + "…" : "(缺)",
  }));
  emit(rows);
}

async function cmdStatus() {
  const all = discover();
  const rows = [];
  for (const h of all) {
    if (!h.id || !h.apiKey) {
      rows.push({ alias: h.alias, name: h.name, state: "?", maxRun: "-", left: "-", cooldown: "no api-key" });
      continue;
    }
    const r = await api(h.apiKey, "GET", `/v1/machines/${h.id}`);
    if (r.status !== 200) {
      rows.push({ alias: h.alias, name: h.name, state: `HTTP ${r.status}`, maxRun: "-", left: "-", cooldown: "-" });
      continue;
    }
    const m = r.json;
    const cd = m.cooldownUntil && Date.parse(m.cooldownUntil) > Date.now();
    rows.push({
      alias: h.alias,
      name: m.name,
      state: m.state,
      maxRun: m.maxRunMinutes,
      left: minutesLeft(m) ?? "-",
      cooldown: cd ? m.cooldownUntil.slice(11, 16) : "-",
    });
  }
  emit(rows);
}

async function cmdPick(flags) {
  const os_ = flags["--os"] || "any";
  const need = Number(flags["--need"] || 0);
  const all = discover();
  const cands = [];
  for (const h of all) {
    if (!h.id || !h.apiKey) continue;
    if (os_ !== "any" && h.os && h.os !== os_) continue;
    const r = await api(h.apiKey, "GET", `/v1/machines/${h.id}`);
    if (r.status !== 200) continue;
    const m = r.json;
    const left = minutesLeft(m) ?? 0;
    const cooling = m.cooldownUntil && Date.parse(m.cooldownUntil) > Date.now();
    cands.push({ alias: h.alias, name: m.name, state: m.state, left, cooling, os: h.os });
  }
  cands.sort((a, b) => {
    const rank = (x) => (x.state === "running" && !x.cooling ? 0 : 1);
    return rank(a) - rank(b) || b.left - a.left;
  });
  const usable = cands.filter((c) => !c.cooling && (c.state === "running" ? c.left >= need : need === 0));
  const picked = usable[0] || cands[0];
  if (!picked) {
    emit({ __text: "没有可用机器" });
    process.exit(1);
  }
  if (flags["--wake"] && picked.state !== "running") {
    const h = findHost(picked.alias);
    await wake(h);
  }
  emit(JSONOUT ? picked : { __text: picked.alias });
}

async function wake(h) {
  const pathMap = { suspended: "resume", stopped: "start" };
  const r = await api(h.apiKey, "GET", `/v1/machines/${h.id}`);
  if (r.status !== 200) return { ok: false, error: `GET ${r.status}` };
  const state = r.json.state;
  if (state === "running") return { ok: true, note: "already running" };
  const action = pathMap[state] || "resume";
  const x = await api(h.apiKey, "POST", `/v1/machines/${h.id}/${action}`, {});
  return { ok: x.status >= 200 && x.status < 300, action, http: x.status };
}

async function cmdWake(alias) {
  const h = findHost(alias);
  const out = await wake(h);
  emit({ __text: `${alias}: ${JSON.stringify(out)}` });
}

async function cmdSleep(alias) {
  const h = findHost(alias);
  const x = await api(h.apiKey, "POST", `/v1/machines/${h.id}/suspend`, {});
  emit({ __text: `${alias}: suspend http=${x.status}` });
}

// ---------- ssh ----------
function sshArgs(h, remoteCmd) {
  const args = ["-o", "StrictHostKeyChecking=accept-new", "-o", "ServerAliveInterval=30"];
  if (h.port) args.push("-p", h.port);
  if (h.user) args.push(`${h.user}@${h.hostname || "ssh.instabox.sh"}`);
  else args.push(h.alias); // 交给 ssh config 解析
  if (remoteCmd) args.push(remoteCmd);
  return args;
}

function sshTargetText(h) {
  if (h.user) return `ssh -p ${h.port || 22} ${h.user}@${h.hostname || "ssh.instabox.sh"}`;
  return `ssh ${h.alias}`;
}

async function cmdSsh(alias) {
  const h = findHost(alias);
  emit({ __text: sshTargetText(h) });
}

function runSsh(h, remoteCmd, { capture = true } = {}) {
  return new Promise((resolve) => {
    const child = spawn("ssh", sshArgs(h, remoteCmd), {
      stdio: capture ? ["ignore", "pipe", "pipe"] : "inherit",
    });
    let out = "";
    let err = "";
    if (capture) {
      child.stdout.on("data", (d) => (out += d));
      child.stderr.on("data", (d) => (err += d));
    }
    child.on("error", (e) => resolve({ code: -1, stdout: "", stderr: String(e) }));
    child.on("close", (code) => resolve({ code, stdout: out, stderr: err }));
  });
}

async function cmdExec(alias, command) {
  const h = findHost(alias);
  const r = await runSsh(h, command);
  if (JSONOUT) emit({ alias, code: r.code, stdout: r.stdout, stderr: r.stderr });
  else {
    process.stdout.write(r.stdout);
    if (r.stderr) process.stderr.write(r.stderr);
    process.exitCode = r.code === 0 ? 0 : 1;
  }
}

function runScp(h, args) {
  return new Promise((resolve) => {
    const port = h.port || "22";
    const dest = h.user ? `${h.user}@${h.hostname || "ssh.instabox.sh"}` : h.alias;
    const child = spawn("scp", ["-P", port, "-o", "StrictHostKeyChecking=accept-new", ...args(dest)], {
      stdio: "inherit",
    });
    child.on("error", () => resolve(1));
    child.on("close", (code) => resolve(code));
  });
}

async function cmdPush(alias, local, remote) {
  const h = findHost(alias);
  const code = await runScp(h, (dest) => [local, `${dest}:${remote}`]);
  emit({ __text: `push ${alias}: exit=${code}` });
}

async function cmdPull(alias, remote, local) {
  const h = findHost(alias);
  const code = await runScp(h, (dest) => [`${dest}:${remote}`, local]);
  emit({ __text: `pull ${alias}: exit=${code}` });
}

// ---------- 参数解析 ----------
function parseFlags(list) {
  const flags = {};
  const pos = [];
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a === "--") {
      // 分隔符：后面的全部算位置参数，不再当选项解析
      pos.push(...list.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const next = list[i + 1];
      if (next !== undefined && !next.startsWith("--")) {
        flags[a] = next;
        i++;
      } else flags[a] = true;
    } else pos.push(a);
  }
  return { flags, pos };
}

const { flags, pos } = parseFlags(rest.slice(1));

const HELP = `instabox 云电脑 —— 本机发现的 instabox 免费机统一入口

  node instabox.mjs list                        列出主机
  node instabox.mjs status                      实时状态
  node instabox.mjs pick [--os linux|android] [--need 90] [--wake]
  node instabox.mjs exec <alias> -- <cmd>       远程执行
  node instabox.mjs push <alias> <local> <remote>
  node instabox.mjs pull <alias> <remote> <local>
  node instabox.mjs wake|sleep <alias>
  node instabox.mjs ssh <alias>                 打印 ssh 命令
  任意命令加 --json 输出机器可读 JSON

发现规则：~/.ssh/config 里 HostName 含 instabox 或 User 以 ibssh_ 开头；
以及 ~/.ssh/hosts/<别名>/ 下有 machine.json / api-key.txt / token.txt 的目录。`;

try {
  switch (cmd) {
    case "list":
      await cmdList();
      break;
    case "status":
      await cmdStatus();
      break;
    case "pick":
      await cmdPick(flags);
      break;
    case "exec": {
      const alias = pos[0];
      const command = pos.slice(1).join(" ");
      if (!alias || !command) throw new Error("用法：exec <alias> -- <cmd>");
      await cmdExec(alias, command);
      break;
    }
    case "push":
      await cmdPush(pos[0], pos[1], pos[2]);
      break;
    case "pull":
      await cmdPull(pos[0], pos[1], pos[2]);
      break;
    case "wake":
      await cmdWake(pos[0]);
      break;
    case "sleep":
      await cmdSleep(pos[0]);
      break;
    case "ssh":
      await cmdSsh(pos[0]);
      break;
    case "help":
    case "-h":
    case "--help":
      process.stdout.write(HELP + "\n");
      break;
    default:
      process.stdout.write(HELP + "\n");
      process.exitCode = 2;
  }
} catch (e) {
  process.stderr.write(String(e.message || e) + "\n");
  process.exitCode = 1;
}
