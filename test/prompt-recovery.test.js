import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { asUsageLimit } from "../server/limits.js";

test("exhausted API credits count as a balance limit", () => {
  const error = asUsageLimit(429, { error: { code: "credit_balance_exhausted" } });
  assert.equal(error.kind, "balance");
  assert.equal(asUsageLimit(429, {}).kind, "usage");
});

test("discarding a saved prompt preserves completed work and rejects stale actions", { timeout: 15_000 }, async () => {
  const directory = await mkdtemp(join(tmpdir(), "relaydesk-recovery-"));
  const child = spawn(process.execPath, [fileURLToPath(new URL("../server/index.js", import.meta.url))], {
    env: { ...process.env, RELAY_PORT: "0", RELAY_DATA_DIR: directory },
    stdio: ["ignore", "pipe", "inherit"],
  });
  const lines = createInterface({ input: child.stdout });
  const closed = once(child, "close");
  try {
    const [urlLine] = await once(lines, "line", { signal: AbortSignal.timeout(6000) });
    const origin = urlLine.match(/http:\/\/127\.0\.0\.1:\d+/)?.[0];
    assert.ok(origin);
    const post = async (path, data, status = 200) => {
      const response = await fetch(origin + path, {
        method: "POST",
        headers: { Origin: origin, "Content-Type": "application/json" },
        body: JSON.stringify(data),
      });
      const result = await response.json();
      assert.equal(response.status, status, result.error);
      return result;
    };

    const { id: profileId } = await post("/api/profiles", { provider: "claude_web", label: "Website" });
    const { id: projectId } = await post("/api/projects", { name: "Test project" });
    const { id } = await post("/api/threads", { imported: "Earlier evidence" }, 201);
    await post("/api/thread", { id, checkpoint: "Keep these notes" });

    const first = await post("/api/web/open", { id, profileId, text: "First question", expectedPending: null });
    await post("/api/web/reply", { id, handoffId: first.chat.web.id, reply: "Completed reply" });
    const second = await post("/api/web/open", { id, profileId, text: "Discard this question", expectedPending: null });
    const pendingId = second.chat.pending;
    const handoffId = second.chat.web.id;
    await post("/api/web/limit", { id, handoffId });
    await post("/api/thread", { id, projectId }, 400);
    await post("/api/thread/discard", { id, pendingId: "stale" }, 400);

    const chat = await post("/api/thread/discard", { id, pendingId });
    assert.equal(chat.checkpoint, "Keep these notes");
    assert.equal(chat.messages.length, 3);
    assert.equal(chat.messages.at(-1).content, "Completed reply");
    assert.equal(chat.pending, null);
    assert.equal(chat.web, null);
    assert.equal(chat.limit, null);
    assert.equal(chat.error, "");
    await post("/api/thread/discard", { id, pendingId }, 400);
    await post("/api/web/reply", { id, handoffId, reply: "Stale website reply" }, 400);
    await post("/api/web/open", { id, profileId, text: "Stale retry", expectedPending: pendingId }, 400);
    assert.equal((await post("/api/thread", { id, projectId })).projectId, projectId);

    const saved = JSON.parse(await readFile(join(directory, "workspace.json"), "utf8"));
    assert.deepEqual(saved.threads[0].messages, chat.messages);
    assert.equal(saved.profiles[0].limit.kind, "usage");
  } finally {
    lines.close();
    child.kill();
    await closed;
    await rm(directory, { force: true, recursive: true });
  }
});
