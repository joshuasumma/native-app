/* global __dirname */
// Builds the frontend's local build and puts it into the app's assets
const { execSync } = require("child_process");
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
