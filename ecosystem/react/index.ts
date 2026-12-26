import { useState, useEffect } from "react";
import type { Frame } from "@usex/raft-cli";

export function useRaftStatus(url = "/api/events") {
  const [current, set] = useState<{
    url: string;
    frame: Frame | null;
    connected: boolean;
  }>({ url, frame: null, connected: false });
  useEffect(() => {
    let active = true;
    const events = new EventSource(url);
    events.addEventListener("state", (event) => {
      if (!active) return;
      try {
        const frame: Frame = JSON.parse(event.data);
        if (typeof frame.clusterId !== "string" || !Array.isArray(frame.nodes))
          throw new Error("Invalid frame");
        set({ url, frame, connected: true });
      } catch {
        set({ url, frame: null, connected: false });
      }
    });
    events.onerror = () => {
      if (active) set({ url, frame: null, connected: false });
    };
    return () => {
      active = false;
      events.close();
    };
  }, [url]);
  return current.url === url ? current : { url, frame: null, connected: false };
}
