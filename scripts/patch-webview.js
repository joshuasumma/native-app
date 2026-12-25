// Closes two ways out of the WebView that react-native-webview has on Android
// (decision 0015: the page reaches nobody). Runs after every install and fails
// if the library changed, so that neither comes back unnoticed.
const fs = require("fs");
const path = require("path");

const root = path.join(
  path.dirname(require.resolve("react-native-webview/package.json")),
  "android/src/main/java/com/reactnativecommunity/webview",
);

function patch(file, find, replace, times) {
  const target = path.join(root, file);
  const source = fs.readFileSync(target, "utf8");
  // Done already
  if (source.split("// DAEX:").length - 1 === times) return;
  if ((source.match(find) ?? []).length !== times) {
    throw new Error(`react-native-webview changed: check ${file}`);
  }
  fs.writeFileSync(target, source.replace(find, replace));
}

// 1. No answer from JavaScript in time lets the navigation happen (both when
// it takes too long and when waiting is interrupted)
patch(
  "RNCWebViewClient.java",
  /(removeLock\(lockIdentifier\);\s+)return false;/g,
  "$1return true; // DAEX: block",
  2,
);

// 2. A download link goes to the system's download manager, past every check
patch(
  "RNCWebViewManagerImpl.kt",
  /(setDownloadListener\(DownloadListener \{[^\n]*->\r?\n)/g,
  "$1            if (url.isNotEmpty()) return@DownloadListener // DAEX: no downloads\n",
  1,
);
