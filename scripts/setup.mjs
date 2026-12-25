import { spawnSync } from "node:child_process";
import { constants, copyFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = fileURLToPath(new URL("../", import.meta.url));
const [major, minor] = process.versions.node.split(".").map(Number);

function runNpm(...args) {
  console.log(`\n> npm ${args.join(" ")}`);
  const result = process.platform === "win32"
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", `npm ${args.join(" ")}`], { cwd: root, stdio: "inherit" })
    : spawnSync("npm", args, { cwd: root, stdio: "inherit" });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`npm ${args.join(" ")} did not finish successfully.`);
}

if (major < 20 || (major === 20 && minor < 9)) {
  console.error(`You have Node.js ${process.versions.node}. Personal Finances needs Node.js 20.9 or newer.`);
  console.error("Install the LTS version from https://nodejs.org, then open a new terminal and run setup again.");
  process.exitCode = 1;
} else {
  try {
    try {
      copyFileSync(new URL("../.env.example", import.meta.url), new URL("../.env.local", import.meta.url), constants.COPYFILE_EXCL);
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
    }

    console.log("Setting up Personal Finances. This may take a few minutes.");
    runNpm(existsSync(new URL("../package-lock.json", import.meta.url)) ? "ci" : "install");
    runNpm("run", "build");
    console.log("\nSetup complete! In this folder, run npm start and open http://localhost:3000 in your browser.");
    console.log("To stop the app, press Ctrl+C in this terminal.");
  } catch (error) {
    console.error(`\nSetup could not finish: ${error.message}`);
    console.error("See the message above, then run setup again.");
    process.exitCode = 1;
  }
}
