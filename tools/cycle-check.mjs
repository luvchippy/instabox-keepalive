// cycle-check —— 单跑时段校验，不连任何真账号
//
//   node tools/cycle-check.mjs
//
// 拿 worker.js 的 fetch handler 直接问 /accounts，打印各种 INSTABOX_CYCLE_AT 输入下
// cycleAt（解析结果）与 cycleWarning（自检警告）。用来配时间点前先确认会不会撞上限。
import worker from "../worker/worker.js";

const base = {
  INSTABOX_API_KEY: "ibk_testkey0000000000000000000000000000000000000000000000",
  TOKEN: "t",
  INSTABOX_CYCLE: "1",
};

const cases = [
  "02:00,06:00,12:30,18:30",
  "02:00,14:00",
  "02:00,25:00,06:00",
  "02:00,02:00,06:00",
  "03:00",
  "abc",
];

for (const c of cases) {
  const env = { ...base, INSTABOX_CYCLE_AT: c };
  const req = new Request("https://x/accounts?token=t");
  const res = await worker.fetch(req, env);
  const j = await res.json();
  const w = j.accounts?.[0]?.cycleWarning;
  const at = j.accounts?.[0]?.cycleAt;
  console.log(`输入 ${JSON.stringify(c).padEnd(26)} cycleAt=${String(at).padEnd(26)} warning=${w ? "有" : "无"}`);
  if (w) console.log("    →", w);
}
