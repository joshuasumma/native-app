// Nothing of the app goes into the device's backup or to a new phone: the way
// there is DAEX's own encrypted backup (decision 0015).
const fs = require("fs");
const path = require("path");
const {
  withAndroidManifest,
  withDangerousMod,
} = require("expo/config-plugins");

const DOMAINS = ["root", "file", "database", "sharedpref", "external"];
const excludes = DOMAINS.map(
  (domain) => `    <exclude domain="${domain}" path="." />`,
).join("\n");

// allowBackup alone does not stop the transfer to a new phone from Android 12
const RULES = `<?xml version="1.0" encoding="utf-8"?>
<data-extraction-rules>
  <cloud-backup>
${excludes}
  </cloud-backup>
  <device-transfer>
${excludes}
  </device-transfer>
</data-extraction-rules>
`;

const withManifest = (config) =>
  withAndroidManifest(config, (mod) => {
    Object.assign(mod.modResults.manifest.application[0].$, {
      "android:allowBackup": "false",
      "android:fullBackupContent": "false",
      "android:dataExtractionRules": "@xml/daex_no_backup",
    });
    return mod;
  });

const withRules = (config) =>
  withDangerousMod(config, [
    "android",
    (mod) => {
      const directory = path.join(
        mod.modRequest.platformProjectRoot,
        "app/src/main/res/xml",
      );
      fs.mkdirSync(directory, { recursive: true });
      fs.writeFileSync(path.join(directory, "daex_no_backup.xml"), RULES);
      return mod;
    },
  ]);

module.exports = (config) => withRules(withManifest(config));
