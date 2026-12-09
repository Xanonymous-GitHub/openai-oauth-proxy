import { execFileSync } from "node:child_process";

export function setup(): void {
  execFileSync("bun", ["run", "build:server"], { stdio: "inherit" });
}
