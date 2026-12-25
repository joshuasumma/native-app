import React from "react";
import { LocalApp } from "@/components/LocalApp";
import { LocalGate } from "@/components/LocalGate";

export default function Index() {
  return <LocalGate>{(session) => <LocalApp session={session} />}</LocalGate>;
}
