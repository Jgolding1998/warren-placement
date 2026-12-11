import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";

const commit = process.env.COMMIT_REF || execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim();
if (!/^[a-f0-9]{40}$/.test(commit)) throw new Error("Expected full Git commit SHA");
writeFileSync(new URL("../netlify/functions/build-version.json", import.meta.url), JSON.stringify({ commit }));
