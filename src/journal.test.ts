import { describe, expect, it, vi } from "vitest";
import { ConnectionJournal, type EngineEvent } from "./journal";

const failed: EngineEvent = {
  id: 1,
  level: "error",
  time: 1735689600,
  engine: "Xray",
  protocol: "XHTTP",
  elapsed_ms: 0,
  code: "probe_timeout",
};

describe("connection journal", () => {
  it("reports a polling failure once until it changes or resolves", () => {
    const journal = new ConnectionJournal();
    journal.watch("connections", "Failed");
    journal.watch("connections", "Failed");
    journal.watch("connections", "Offline");
    expect(journal.snapshot().map((entry) => entry.text)).toEqual([
      "Failed",
      "Offline",
    ]);
    journal.clear();
    journal.watch("connections", "Offline");
    expect(journal.snapshot()).toHaveLength(0);
    journal.watch("connections", null);
    journal.watch("connections", "Offline");
    expect(journal.snapshot()).toHaveLength(1);
  });

  it("tracks failures independently across routes and subscriptions", () => {
    const journal = new ConnectionJournal();
    const failed = new Map([["a", "Offline"]]);
    journal.sync("route:", failed);
    journal.sync("subscription:", failed);
    journal.sync("route:", new Map());
    journal.sync("subscription:", failed);
    journal.sync("route:", failed);
    expect(journal.snapshot()).toHaveLength(3);
  });

  it("does not suppress repeated commands, but removes credentials from every line", () => {
    const journal = new ConnectionJournal();
    const error = new Error(
      "Error https://test.invalid/t1234\nVLESS://hidden@example.invalid passWord=hidden",
    );
    journal.error(error);
    journal.error(error);
    expect(journal.snapshot()).toHaveLength(2);
    for (const entry of journal.snapshot()) {
      expect(entry.text).not.toMatch(/hidden|invalid|t1234|\n/);
      expect(entry.level).toBe("error");
    }
  });

  it.each(["engine", "runtime"])(
    "keeps details once when %s reports first",
    (first) => {
      const journal = new ConnectionJournal();
      journal.beginConnection("a", "Sofia / XHTTP");
      journal.status("connecting", "a", "Connecting", null);
      const status = () =>
        journal.status("failed", "a", "Timeout", failed.code);
      if (first === "runtime") status();
      journal.events([failed]);
      if (first === "engine") status();
      const entries = journal.snapshot();
      expect(entries).toHaveLength(2);
      expect(entries[0].text).toContain("Sofia / XHTTP");
      expect(entries[1].text).toContain("Xray / XHTTP");
      expect(entries[1].text).toContain("0 мс");
      journal.beginConnection("a", "Sofia / XHTTP");
      status();
      expect(
        journal.snapshot().filter((entry) => entry.level === "error"),
      ).toHaveLength(2);
    },
  );

  it("limits the buffer and notifies subscribers once per batch", () => {
    const journal = new ConnectionJournal();
    const listener = vi.fn();
    const unsubscribe = journal.subscribe(listener);
    journal.events(Array.from({ length: 510 }, (_, id) => ({ ...failed, id })));
    expect(journal.snapshot()).toHaveLength(500);
    expect(journal.snapshot()[0].id).toBe(11);
    expect(listener).toHaveBeenCalledTimes(1);
    unsubscribe();
    journal.clear();
    expect(listener).toHaveBeenCalledTimes(1);
  });
});
