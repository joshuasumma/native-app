// EAS only: lets npm read the private daex-core with the token from EAS's
// secret store. The build machine is thrown away afterwards.
const { execFileSync } = require("child_process");

const token = process.env.DAEX_CORE_TOKEN;
if (!token) throw new Error("The EAS secret DAEX_CORE_TOKEN is missing");

execFileSync("git", [
  "config",
  "--global",
  `url.https://x-access-token:${token}@github.com/.insteadOf`,
  "ssh://git@github.com/",
]);
