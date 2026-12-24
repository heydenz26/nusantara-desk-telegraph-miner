// Scores the miner's /url-scan endpoint against the labeled evaluation-pool
// cases in ./eval-pool/url-scan-cases.jsonl. Labels are ground truth by
// construction (official domains vs impersonation/bait constructions).
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";

const PORT = 8798;
const base = `http://127.0.0.1:${PORT}`;
const child = spawn("node", ["server.mjs"], { cwd: new URL(".", import.meta.url).pathname, env: { ...process.env, PORT: String(PORT) }, stdio: "ignore" });
await new Promise(r => setTimeout(r, 800));

const cases = readFileSync(new URL("./eval-pool/url-scan-cases.jsonl", import.meta.url), "utf8")
  .trim().split("\n").map(l => JSON.parse(l));
let correct = 0;
const confusion = {};
for (const c of cases) {
  const r = await fetch(`${base}/url-scan?url=${encodeURIComponent(c.url)}`);
  const d = await r.json();
  const ok = d.verdict === c.expected;
  if (ok) correct++;
  const key = `${c.expected} -> ${d.verdict}`;
  confusion[key] = (confusion[key] || 0) + 1;
  console.log(`${ok ? "OK  " : "MISS"} expected=${c.expected} got=${d.verdict} score=${d.risk_score} ${c.url}`);
}
console.log(`\nAccuracy: ${correct}/${cases.length} = ${(100 * correct / cases.length).toFixed(1)}%`);
console.log("Confusion:", JSON.stringify(confusion, null, 2));
child.kill();
process.exit(correct === cases.length ? 0 : 1);
