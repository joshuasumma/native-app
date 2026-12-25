import React from "react";
import { LocalApp } from "@/components/LocalApp";
import { LocalGate } from "@/components/LocalGate";

export default function Index() {
  return (
    <LocalGate>
      {(session, lock) => <LocalApp session={session} onLock={lock} />}
    </LocalGate>
  );
}
