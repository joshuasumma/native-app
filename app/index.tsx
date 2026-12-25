import React from "react";
import { DaexWebView } from "@/components/DaexWebView";
import { LocalGate } from "@/components/LocalGate";

export default function Index() {
  return (
    <LocalGate>{(gateway) => <DaexWebView gateway={gateway} />}</LocalGate>
  );
}
