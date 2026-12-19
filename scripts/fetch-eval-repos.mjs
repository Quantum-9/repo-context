// Clone each eval repo at its pinned commit into eval/repos/<name>.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync } from "node:fs";

const { repos } = JSON.parse(readFileSync("eval/cases.json", "utf8"));
mkdirSync("eval/repos", { recursive: true });
for (const [name, { url, commit }] of Object.entries(repos)) {
  const dir = `eval/repos/${name}`;
  if (existsSync(`${dir}/.git`)) continue;
  const git = (...args) => execFileSync("git", args, { stdio: "inherit" });
  git("init", "-q", dir);
  git("-C", dir, "fetch", "-q", "--depth", "1", url, commit);
  git("-C", dir, "checkout", "-q", "FETCH_HEAD");
  console.log(`fetched ${name} @ ${commit.slice(0, 7)}`);
}
