import assert from "node:assert/strict";
import { it } from "node:test";
import { useRaftStatus } from "@usex/raft-react";
import { Window } from "happy-dom";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
it("observes state, rejects bad frames and closes subscriptions on unmount", async () => {
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.window = new Window();
  const root = createRoot(window.document.createElement("div"));
  let stream, latest;
  globalThis.EventSource = class extends EventTarget {
    constructor(url) {
      super();
      stream = this;
      this.url = url;
    }
    close() {
      this.closed = true;
    }
  };
  function Probe({ url }) {
    latest = useRaftStatus(url);
    return null;
  }
  const emit = (data) =>
    act(() => {
      stream.dispatchEvent(new MessageEvent("state", { data }));
    });
  try {
    await act(() => root.render(createElement(Probe)));
    const first = stream;
    await emit('{"nodes":[],"clusterId":"a"}');
    assert.equal(latest.frame.clusterId, "a");
    await emit("broken");
    assert.equal(latest.frame, null);
    await act(() => root.render(createElement(Probe, { url: "/new" })));
    assert.ok(first.closed);
    await emit('{"nodes":[],"clusterId":"b"}');
    await act(() => stream.onerror());
    assert.equal(latest.connected, false);
  } finally {
    await act(() => root.unmount());
    await window.happyDOM.close();
  }
  assert.ok(stream.closed);
});
