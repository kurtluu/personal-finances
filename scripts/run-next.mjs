import { spawn } from "node:child_process";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);
const [command, ...args] = process.argv.slice(2);
const child = spawn(process.execPath, [
  require.resolve("next/dist/bin/next"), command,
  "--hostname", process.env.HOST || "127.0.0.1",
  "--port", process.env.PORT || "3000",
  ...args,
], { stdio: "inherit" });

child.on("error", (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on("exit", (code, signal) => {
  if (signal) {
    process.removeAllListeners(signal);
    process.kill(process.pid, signal);
  }
  else process.exitCode = code;
});

process.on("SIGTERM", () => child.kill("SIGTERM"));
