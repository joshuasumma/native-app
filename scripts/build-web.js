/* global __dirname */
// Builds the frontend's local build and puts it into the app's assets
const { execSync } = require("child_process");
const { createHash } = require("crypto");
const fs = require("fs");
const path = require("path");

const frontend = path.resolve(__dirname, "../../../daex-frontend");
execSync("npm run build:native", { cwd: frontend, stdio: "inherit" });

const target = path.resolve(__dirname, "../assets/web");
fs.mkdirSync(target, { recursive: true });
fs.copyFileSync(
  path.join(frontend, "dist-native/index.html"),
  path.join(target, "index.html"),
);

// Gradle only rebuilds the app's bundle when a script changes, not the page:
// without this, an APK silently keeps the old interface
const hash = createHash("sha256")
  .update(fs.readFileSync(path.join(target, "index.html")))
  .digest("hex");
fs.writeFileSync(path.join(target, "stamp.js"), `// ${hash}\n`);
