/* global __dirname */
// The test app next to the real one (see app.config.js):
//   npm run test-app:build              the APK, after native changes
//   npm run test-app:update -- "what"   sends everything else to the phone
const { execFileSync } = require("child_process");
const path = require("path");

const [task, ...words] = process.argv.slice(2);
const root = path.resolve(__dirname, "..");
const android = path.join(root, "android");
const isWindows = process.platform === "win32";

const env = { ...process.env, APP_VARIANT: "test", CI: "1" };
const run = (command, args, cwd = root) => {
  const [file, rest] = isWindows
    ? ["cmd.exe", ["/d", "/c", command, ...args]]
    : [command, args];
  execFileSync(file, rest, { cwd, env, stdio: "inherit" });
};

if (task === "build") {
  run("npm", ["run", "build:web"]);
  run("npx", ["expo", "prebuild", "-p", "android", "--no-install"]);
  // For phones and for the emulator
  run(
    isWindows ? ".\\gradlew.bat" : "./gradlew",
    [
      "app:assembleRelease",
      "-PreactNativeArchitectures=arm64-v8a,x86_64",
      // The default is too little for Android's lint when all is built anew
      "-Dorg.gradle.jvmargs=-Xmx4g -XX:MaxMetaspaceSize=1536m",
      "--console=plain",
      "-q",
    ],
    android,
  );
} else if (task === "update") {
  // cmd.exe would read more into other characters
  const message = words.join(" ").replace(/[^\p{L}\p{N} .,-]/gu, "") || "Test";
  run("npm", ["run", "build:web"]);
  run("npx", [
    "eas-cli@latest",
    "update",
    "--channel=test",
    "--environment=preview",
    "--platform=android",
    "--non-interactive",
    `--message=${message}`,
  ]);
} else {
  throw new Error("build or update?");
}
