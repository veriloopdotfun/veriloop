import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { handleMcpRequest, MCP_TOOLS } from "../src/mcp/server.js";

const tempDirs: string[] = [];

async function makeTempRepoWithConfig(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "veriloop-mcp-repo-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-b", "main"], { cwd: dir, stdio: "ignore" });
  execFileSync("git", ["config", "user.email", "test@veriloop.local"], { cwd: dir });
  execFileSync("git", ["config", "user.name", "Veriloop Test"], { cwd: dir });
  await writeFile(join(dir, "app.ts"), "export const ok = true;\n", "utf8");
  await writeFile(
    join(dir, "veriloop.json"),
    JSON.stringify({
      name: "mcp-demo",
      doctor: [{ id: "has-app", exists: "app.ts" }],
      checks: [{ id: "echo-ok", tier: "static", command: "echo verified-ok" }],
    }),
    "utf8",
  );
  execFileSync("git", ["add", "."], { cwd: dir });
  execFileSync("git", ["commit", "-m", "init"], { cwd: dir, stdio: "ignore" });
  return dir;
}

afterEach(async () => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  }
});

describe("MCP server (universal multi-agent protocol)", () => {
  it("handles initialize, ping, tools/list, and tools/call for doctor, verify, and decisions", async () => {
    const repo = await makeTempRepoWithConfig();

    const initResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: { protocolVersion: "2025-03-26" },
    });
    expect(initResp?.id).toBe(1);
    expect((initResp?.result as { protocolVersion: string }).protocolVersion).toBe("2025-03-26");

    const notifResp = await handleMcpRequest({
      jsonrpc: "2.0",
      method: "notifications/initialized",
    });
    expect(notifResp).toBeNull();

    const listResp = await handleMcpRequest({ jsonrpc: "2.0", id: 2, method: "tools/list" });
    const listedTools = (listResp?.result as { tools: typeof MCP_TOOLS }).tools;
    expect(listedTools.map((t) => t.name)).toEqual([
      "veriloop_doctor",
      "veriloop_setup",
      "veriloop_verify",
      "veriloop_fleet",
      "veriloop_decisions",
      "veriloop_lint_skills",
    ]);

    const docResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 3,
      method: "tools/call",
      params: { name: "veriloop_doctor", arguments: { repo } },
    });
    const docPayload = JSON.parse(
      (docResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(docPayload.ok).toBe(true);
    expect(docPayload.project).toBe("mcp-demo");

    const verifyResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 4,
      method: "tools/call",
      params: { name: "veriloop_verify", arguments: { repo, tier: "static" } },
    });
    const verifyPayload = JSON.parse(
      (verifyResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(verifyPayload.verdict).toBe("PASS");
    expect(verifyPayload.passedCount).toBe(1);

    const decResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 5,
      method: "tools/call",
      params: { name: "veriloop_decisions", arguments: { repo, limit: 10 } },
    });
    const decPayload = JSON.parse(
      (decResp?.result as { content: Array<{ text: string }> }).content[0]!.text,
    );
    expect(decPayload.rows.length).toBe(1);
    expect(decPayload.rows[0].verdict).toBe("PASS");

    const unknownResp = await handleMcpRequest({
      jsonrpc: "2.0",
      id: 6,
      method: "tools/call",
      params: { name: "does_not_exist", arguments: {} },
    });
    expect((unknownResp?.result as { isError?: boolean }).isError).toBe(true);
  });

  it("speaks valid newline-delimited JSON-RPC over stdio when spawned via dist/cli.js mcp", async () => {
    const cliPath = resolve("dist/cli.js");
    if (!existsSync(cliPath)) return;

    const child = spawn(process.execPath, [cliPath, "mcp"], {
      stdio: ["pipe", "pipe", "pipe"],
    });

    const responses: Array<Record<string, unknown>> = [];
    const done = new Promise<void>((resolveDone, rejectDone) => {
      let buf = "";
      const timer = setTimeout(() => {
        child.kill("SIGKILL");
        rejectDone(new Error("MCP stdio test timed out"));
      }, 8000);
      timer.unref();

      child.stdout.on("data", (chunk: Buffer) => {
        buf += chunk.toString("utf8");
        const lines = buf.split("\n");
        buf = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          responses.push(JSON.parse(line) as Record<string, unknown>);
        }
      });
      child.on("close", () => {
        clearTimeout(timer);
        resolveDone();
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectDone(err);
      });
    });

    child.stdin.write(
      JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2024-11-05" } }) +
        "\n",
    );
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 2, method: "ping" }) + "\n");
    child.stdin.write(JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list" }) + "\n");
    child.stdin.end();

    await done;
    expect(responses).toHaveLength(3);
    expect(responses[0]?.id).toBe(1);
    expect(responses[1]?.id).toBe(2);
    expect(responses[2]?.id).toBe(3);
    expect(((responses[2]?.result as { tools: unknown[] }).tools).length).toBe(6);
  });
});
