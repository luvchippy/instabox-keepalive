#!/usr/bin/env node
// 把本 skill 安装（或更新）到各个 agent 的技能目录。
//
//   node scripts/install.mjs            # 装到所有已检测到的 agent
//   node scripts/install.mjs --list     # 只看会装到哪
//   node scripts/install.mjs --only codex,zcode
//
// 幂等：已存在则整体覆盖（先删后拷），不会残留旧版本文件。

import fs from "node:fs";
import path from "node:path";
import os from "node:os";

const HOME = os.homedir();
const SELF = path.dirname(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, "$1")));
const NAME = path.basename(SELF);

// 各 agent 的技能根（存在才装；~/.claude/skills 不存在就跳过，避免造出空目录）
const TARGETS = [
  { id: "dsh", dir: path.join(HOME, ".dsh", "skills"), note: "DSH 用户根（需要 profile 的 includeDefaultRoots 打开，或把本目录加进 customSkillDirs）" },
  { id: "codex", dir: path.join(HOME, ".codex", "skills"), note: "Codex CLI" },
  { id: "zcode", dir: path.join(HOME, ".zcode", "skills"), note: "ZCode" },
  { id: "claude", dir: path.join(HOME, ".claude", "skills"), note: "Claude Code" },
  { id: "agents", dir: path.join(HOME, ".agents", "skills"), note: "共享 agent 配置根（多工具会扫）" },
];

const argv = process.argv.slice(2);
const LIST_ONLY = argv.includes("--list");
const onlyIdx = argv.indexOf("--only");
const only = onlyIdx >= 0 && argv[onlyIdx + 1] ? argv[onlyIdx + 1].split(",").map((s) => s.trim()) : null;

function copyRecursive(src, dst) {
  fs.rmSync(dst, { recursive: true, force: true });
  fs.cpSync(src, dst, { recursive: true });
}

const picked = TARGETS.filter((t) => (only ? only.includes(t.id) : true));
let installed = 0;

for (const t of picked) {
  const exists = fs.existsSync(t.dir);
  if (!exists && t.id !== "codex" && t.id !== "agents") {
    // 只在已知会被扫描的目录下动手；其余不存在就跳过，不擅自建目录
    console.log(`skip  ${t.id.padEnd(7)} ${t.dir}  （目录不存在）`);
    continue;
  }
  const dest = path.join(t.dir, NAME);
  if (LIST_ONLY) {
    console.log(`would ${t.id.padEnd(7)} ${dest}`);
    continue;
  }
  fs.mkdirSync(t.dir, { recursive: true });
  copyRecursive(SELF, dest);
  console.log(`ok    ${t.id.padEnd(7)} ${dest}`);
  installed++;
}

console.log();
console.log(`skill: ${NAME}`);
if (LIST_ONLY) console.log("（--list 模式，未写入任何文件）");
else console.log(`安装/更新完成：${installed} 处`);

console.log();
console.log("提示：");
console.log("- 脚本只读 ~/.ssh 下的配置与凭据，不写任何东西；本目录本身不含凭据。");
console.log("- DSH 只有把本目录加进 profile 的 customSkillDirs（或打开 includeDefaultRoots）才会看到它。");
console.log("- 各 agent 的技能目录通常需要重开一个会话才会重新扫描。");
