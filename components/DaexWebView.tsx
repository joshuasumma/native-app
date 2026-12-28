import React, { useCallback, useEffect, useRef, useState } from "react";
import { ActivityIndicator, Alert, BackHandler, Platform } from "react-native";
import { Edge, SafeAreaView } from "react-native-safe-area-context";
import { WebView, WebViewMessageEvent } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";
import { Asset } from "expo-asset";
import { File } from "expo-file-system";
import * as Linking from "expo-linking";
import { LocalGateway } from "@/local/LocalGateway";
import type { Session } from "@/local/session";

/**
 * The interface, loaded from the app itself. It gets to the database only
 * through the gateway, and nowhere else at all (decision 0015): it loads once,
 * every navigation after that is refused, and its CSP allows no connection.
 */

// Only a name for the page's storage and routes; nothing is ever fetched from it
const ORIGIN = "https://daex.invalid/";

/** Built by `npm run build:web` */
async function loadInterface() {
  const asset = Asset.fromModule(require("../assets/web/index.html"));
  await asset.downloadAsync();
  return new File(asset.localUri!).text();
}

const openAfterAsking = (url: string) => {
  if (!/^(https?|mailto):/i.test(url)) return;
  Alert.alert("Link öffnen?", url, [
    { text: "Abbrechen", style: "cancel" },
    { text: "Öffnen", onPress: () => Linking.openURL(url).catch(() => {}) },
  ]);
};

export function DaexWebView({
  gateway,
  onAdopted,
  onOpenBackup,
}: {
  gateway: LocalGateway;
  onAdopted: Session["onAdopted"];
  onOpenBackup: () => void;
}) {
  const webViewRef = useRef<WebView>(null);
  const [html, setHtml] = useState<string | null>(null);
  const [canGoBack, setCanGoBack] = useState(false);
  // Changed to load the page again after the system ended its process
  const [instance, setInstance] = useState(0);
  // iOS asks about the first load too, Android does not
  const loaded = useRef(false);

  useEffect(() => {
    loadInterface().then(setHtml, () =>
      Alert.alert("DAEX", "Die Oberfläche fehlt in diesem Build."),
    );
  }, []);

  useEffect(() => {
    if (Platform.OS !== "android") return;
    const sub = BackHandler.addEventListener("hardwareBackPress", () => {
      if (!canGoBack) return false;
      webViewRef.current?.goBack();
      return true;
    });
    return () => sub.remove();
  }, [canGoBack]);

  const onShouldStartLoadWithRequest = ({ url }: ShouldStartLoadRequest) => {
    if (Platform.OS === "ios" && !loaded.current && url === ORIGIN) {
      loaded.current = true;
      return true;
    }
    openAfterAsking(url);
    return false;
  };

  // To onNativeMessage in the frontend's nativeBridge.ts
  const send = useCallback((message: object) => {
    // Stringified twice: once for the message, once as a JS string literal
    webViewRef.current?.injectJavaScript(
      `window.dispatchEvent(new MessageEvent("message", { data: ${JSON.stringify(
        JSON.stringify(message),
      )} })); true;`,
    );
  }, []);

  useEffect(() => {
    onAdopted(({ taskIds: ids, areas, projects, planning }) =>
      send({ type: "TASKS_CHANGED", ids, areas, projects, planning }),
    );
    return () => onAdopted(null);
  }, [onAdopted, send]);

  const onMessage = async (event: WebViewMessageEvent) => {
    let message;
    try {
      message = JSON.parse(event.nativeEvent.data);
    } catch {
      return;
    }
    // Only shows the screen; what happens there, the user taps
    if (message?.type === "OPEN_BACKUP") return onOpenBackup();
    if (message?.type !== "LOCAL_REQUEST") return;
    if (typeof message.requestId !== "string") return;
    // Never fails, and checks event and payload itself
    send({
      type: "RESPONSE",
      requestId: message.requestId,
      ok: true,
      data: await gateway.handle(message.event, message.payload),
    });
  };

  const reload = () => {
    loaded.current = false;
    setInstance((n) => n + 1);
  };

  return (
    <SafeAreaView
      style={{ flex: 1 }}
      edges={
        ["top", "left", "right", Platform.OS !== "ios" && "bottom"].filter(
          Boolean,
        ) as Edge[]
      }
    >
      {html === null ? (
        <ActivityIndicator style={{ flex: 1 }} />
      ) : (
        <WebView
          key={instance}
          ref={webViewRef}
          style={{ flex: 1 }}
          source={{ html, baseUrl: ORIGIN }}
          // All of them, so that each one is asked about here; the library would
          // open anything not listed in the browser without a question
          originWhitelist={["*"]}
          onShouldStartLoadWithRequest={onShouldStartLoadWithRequest}
          setSupportMultipleWindows={false}
          allowFileAccess={false}
          mixedContentMode="never"
          javaScriptEnabled
          domStorageEnabled
          bounces={false}
          injectedJavaScriptBeforeContentLoaded="window.__DAEX_NATIVE__ = true; true;"
          onMessage={onMessage}
          onNavigationStateChange={(nav) => setCanGoBack(nav.canGoBack)}
          onRenderProcessGone={reload}
          onContentProcessDidTerminate={reload}
        />
      )}
    </SafeAreaView>
  );
}
