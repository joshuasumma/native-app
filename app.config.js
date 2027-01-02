/**
 * app.json, and on top of it the test app: APP_VARIANT=test.
 *
 * Only the test app loads new code from Expo (EAS Update), to try changes on
 * a phone without a new build. The real app runs what it was built with.
 */
const IS_TEST = process.env.APP_VARIANT === "test";

/**
 * What the native part of the test app can do. Raise it with every change
 * there (a native package, app.json, plugins/), then build and install it
 * again: an update only reaches builds of the same number.
 */
const TEST_RUNTIME = "test-1";

module.exports = ({ config }) => {
  if (!IS_TEST) return { ...config, updates: { enabled: false } };
  return {
    ...config,
    name: "DAEX Test",
    scheme: "daex-test",
    ios: { ...config.ios, bundleIdentifier: "app.daex.test" },
    android: { ...config.android, package: "app.daex.test" },
    runtimeVersion: TEST_RUNTIME,
    updates: {
      url: `https://u.expo.dev/${config.extra.eas.projectId}`,
      requestHeaders: { "expo-channel-name": "test" },
      checkAutomatically: "ON_LOAD",
      // So that the new version is there on the first start, not the second
      fallbackToCacheTimeout: 15000,
    },
  };
};
