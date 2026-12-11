import { readFileSync } from "node:fs";

const version = readFileSync(new URL("./build-version.json", import.meta.url), "utf8");
export default async function versionHandler() {
  return new Response(version, {
    headers: { "Content-Type": "application/json", "Cache-Control": "no-store" }
  });
}
export const config = { path: "/version", method: "GET" };
