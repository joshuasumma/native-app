// SPIKE (offline-app step 1): thrown away afterwards
import { Asset } from "expo-asset";
import * as Crypto from "expo-crypto";
import { File } from "expo-file-system";
import * as SecureStore from "expo-secure-store";
import * as SQLite from "expo-sqlite";
import { useEffect, useRef, useState } from "react";
import { Pressable, ScrollView, Text, View } from "react-native";
import { WebView } from "react-native-webview";
import * as core from "daex-core";

const T0 = Date.now();
// Shown on the screen: a release build on the iPhone has no log to read
let lines: string[] = [];
let show: (lines: string[]) => void = () => {};
const log = (name: string, value: unknown) => {
  const line = `${name}: ${typeof value === "string" ? value : JSON.stringify(value)}`;
  console.log(`SPIKE ${line}`);
  lines = [...lines, line];
  show(lines);
};
const attempt = async (name: string, run: () => unknown) => {
  try {
    log(name, (await run()) ?? "ok");
  } catch (e) {
    log(name, `ERROR ${e}`);
  }
};

async function database() {
  const key = Array.from(Crypto.getRandomBytes(32), (b) => b.toString(16).padStart(2, "0")).join("");
  await SQLite.deleteDatabaseAsync("spike.db").catch(() => {});
  const open = async (k?: string) => {
    const db = await SQLite.openDatabaseAsync("spike.db", { useNewConnection: true });
    if (k) await db.execAsync(`PRAGMA key = "x'${k}'"`);
    return db;
  };
  const db = await open(key);
  await attempt("cipher_version", () => db.getFirstAsync("PRAGMA cipher_version"));
  await db.execAsync("CREATE TABLE t (id TEXT, title TEXT)");
  const t = Date.now();
  await db.withTransactionAsync(async () => {
    for (let i = 0; i < 1000; i++) await db.runAsync("INSERT INTO t VALUES (?, ?)", `${i}`, "GEHEIMTITEL");
  });
  log("1000 inserts ms", Date.now() - t);
  await db.closeAsync();
  const again = await open(key);
  await attempt("reopen", () => again.getFirstAsync("SELECT count(*) n FROM t"));
  await again.closeAsync();
  const none = await open();
  await attempt("open without key (must fail)", () => none.getFirstAsync("SELECT count(*) n FROM t"));
  await none.closeAsync().catch(() => {});
  const wrong = await open("00".repeat(32));
  await attempt("open with wrong key (must fail)", () => wrong.getFirstAsync("SELECT count(*) n FROM t"));
  await wrong.closeAsync().catch(() => {});
}

async function kernel() {
  await attempt("core tools", async () => {
    const now = new Date("2026-07-01T10:00:00Z");
    let seq = 0;
    const changes: core.Change[] = [];
    const store = {
      getTimeZone: async () => "Europe/Berlin",
      commit: async (_: unknown, c: core.Change[]) => void changes.push(...c),
      listOpenTasks: async () => [],
      listCurrentObjectives: async () => [],
      listSchedule: async () => [
        { id: "s", title: "Woche", type: "default", start: new Date("2026-06-24T07:00:00Z"), end: new Date("2026-06-24T08:00:00Z"),
          recurrence: ["RRULE:FREQ=WEEKLY;BYDAY=WE"], taskId: null, taskTitle: null },
      ],
    } as unknown as core.DaexStore;
    const ctx = { store, now, newId: () => `id${++seq}`, actor: { userId: "u", source: "app", client: null } };
    await core.createTasksTool.run(ctx, { tasks: [{ title: " A ", dueDate: "2026-07-02" }, { title: "B", dueDate: "2026-12-24" }] });
    const day = await core.getDailyContextTool.run(ctx, {});
    return { due: changes.map((c) => (c as any).after.dueDate), now: day.now, date: day.date, appointments: day.appointments };
  });
}

// Runs in the page before the app: reports what gets out
const PROBE = `
  window.__DAEX_NATIVE__ = true;
  const say = (n, v) => window.ReactNativeWebView.postMessage(JSON.stringify({ n, v: String(v) }));
  window.addEventListener("error", (e) => say("page error", e.message));
  window.addEventListener("unhandledrejection", (e) => say("page rejection", e.reason));
  const started = performance.now();
  const wait = setInterval(() => {
    const root = document.getElementById("root");
    if (!root || root.innerText.trim().length < 20) return;
    clearInterval(wait);
    say("first text ms", Math.round(performance.now() - started));
    say("text", root.innerText.slice(0, 200).replace(/\\n/g, " | "));
    say("origin", location.origin + " " + location.pathname + " secure=" + isSecureContext);
    try { localStorage.setItem("x", "1"); say("localStorage", localStorage.getItem("x")); } catch (e) { say("localStorage", e); }
    try { history.pushState({}, "", "/task/1"); say("pushState", location.pathname); history.back(); } catch (e) { say("pushState", e); }
    fetch("https://example.com", { mode: "no-cors" }).then(() => say("fetch (must fail)", "WENT OUT"), (e) => say("fetch (must fail)", e));
    setTimeout(() => { location.href = "https://example.com/?leak=1"; }, 1500);
    setTimeout(() => say("still here", location.href), 4000);
  }, 20);
  true;`;

export default function Spike() {
  const [html, setHtml] = useState<string>();
  const [shown, setShown] = useState<string[]>([]);
  show = setShown;
  const started = useRef(0);
  useEffect(() => {
    (async () => {
      log("app js start", new Date(T0).toISOString());
      await attempt("load html", async () => {
        const asset = await Asset.fromModule(require("../assets/web/index.html")).downloadAsync();
        const text = await new File(asset.localUri!).text();
        started.current = Date.now();
        setHtml(text);
        return `${text.length} chars after ${Date.now() - T0} ms`;
      });
      await kernel();
      await database();
      log("canUseBiometricAuthentication", SecureStore.canUseBiometricAuthentication());
    })();
  }, []);
  const key = async () => {
    const options = { requireAuthentication: true, authenticationPrompt: "DAEX entsperren", keychainAccessible: SecureStore.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
    await attempt("key get", async () => (await SecureStore.getItemAsync("spike", options)) ?? "null");
    await attempt("key set", () => SecureStore.setItemAsync("spike", "secret", options));
    await attempt("key get again", () => SecureStore.getItemAsync("spike", options));
  };
  return (
    <View style={{ flex: 1, paddingTop: 50 }}>
      <Pressable onPress={key} style={{ padding: 16, backgroundColor: "#ddd" }}>
        <Text>Schluessel testen</Text>
      </Pressable>
      <ScrollView style={{ flex: 1 }}>
        <Text selectable style={{ fontSize: 11, padding: 8 }}>
          {shown.join("\n")}
        </Text>
      </ScrollView>
      {html && (
        <WebView
          style={{ flex: 1 }}
          source={{ html, baseUrl: "https://app.daex.invalid/" }}
          originWhitelist={["*"]}
          injectedJavaScriptBeforeContentLoaded={PROBE}
          onMessage={(e) => {
            const { n, v } = JSON.parse(e.nativeEvent.data);
            // The app's own bridge messages
            if (!n) return;
            log(`page ${n} (+${Date.now() - started.current})`, v);
          }}
          onShouldStartLoadWithRequest={(r) => {
            const own = r.url.startsWith("https://app.daex.invalid/") || r.url.startsWith("about:") || r.url.startsWith("data:");
            log("navigation", `${own ? "allow" : "BLOCK"} ${r.url.slice(0, 80)}`);
            return own;
          }}
        />
      )}
    </View>
  );
}
