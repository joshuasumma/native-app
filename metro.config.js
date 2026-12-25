const { getDefaultConfig } = require("expo/metro-config");

const config = getDefaultConfig(__dirname);
// The frontend, built as one file (assets/web/index.html)
config.resolver.assetExts.push("html");

module.exports = config;
