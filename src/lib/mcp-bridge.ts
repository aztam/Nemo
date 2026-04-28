// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

/**
 * MCP bridge: manage stdio-to-HTTP proxies that expose host-side MCP servers
 * to sandboxes via egress policies and host.docker.internal.
 *
 * The host runs scripts/mcp-proxy.js per registered server. The sandbox reaches
 * the proxy through OpenShell's egress proxy after a per-port rule is approved.
 */

import { spawn, spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import * as registry from "./registry";
import type { McpBridgeEntry } from "./registry";
import { resolveOpenshell } from "./resolve-openshell";
import { SCRIPTS } from "./runner";

export const MCP_PORT_START = 3100;
export const MCP_PORT_END = 3199;
export const MCP_HOST = "host.docker.internal";

const PROXY_SCRIPT = path.join(SCRIPTS, "mcp-proxy.js");
const VALID_NAME_RE = /^[a-zA-Z][a-zA-Z0-9_-]*$/;
const VALID_ENV_RE = /^[A-Za-z_][A-Za-z0-9_]*$/;

export interface AddOptions {
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  port?: number;
}

// ── Validation ──────────────────────────────────────────────────

/**
 * Validate an MCP server identifier. Accepts the same characters as the
 * legacy CLI (mixed case + hyphens/underscores) but is local to this module
 * because sandbox names use a stricter RFC 1123 grammar elsewhere.
 */
export function validateMcpName(name: string, label = "name"): void {
  if (!name || !VALID_NAME_RE.test(name) || name.length > 64) {
    console.error(`  Invalid ${label} '${String(name).slice(0, 64)}'.`);
    console.error(
      "  Names must start with a letter and contain only letters, digits, hyphens, and underscores.",
    );
    process.exit(1);
  }
}

function validateEnvName(name: string): void {
  if (!name || !VALID_ENV_RE.test(name) || name.length > 128) {
    console.error(`  Invalid environment variable name '${String(name).slice(0, 128)}'.`);
    console.error("  Names must match [A-Za-z_][A-Za-z0-9_]* (e.g., GITHUB_TOKEN).");
    process.exit(1);
  }
}

// ── PID file helpers ────────────────────────────────────────────

function pidDir(sandboxName: string): string {
  return `/tmp/nemoclaw-services-${sandboxName}`;
}

function pidFile(sandboxName: string, serverName: string): string {
  return path.join(pidDir(sandboxName), `mcp-${serverName}.pid`);
}

function writePidFile(filePath: string, pid: number): void {
  fs.writeFileSync(filePath, `${pid}\n${Date.now()}`);
}

/**
 * Read the PID file and return the process id if the proxy is alive,
 * or false otherwise. Treats PID files older than 30 days as stale to
 * guard against PID recycling across long-running hosts.
 */
export function isRunning(pidPath: string): number | false {
  try {
    const content = fs.readFileSync(pidPath, "utf-8").trim();
    const lines = content.split("\n");
    const pid = Number.parseInt(lines[0] ?? "", 10);
    const startTime = Number.parseInt(lines[1] ?? "", 10) || 0;
    if (!Number.isFinite(pid) || pid <= 0) return false;
    process.kill(pid, 0);
    if (startTime && Date.now() - startTime > 30 * 24 * 60 * 60 * 1000) {
      return false;
    }
    return pid;
  } catch {
    return false;
  }
}

// ── Port management ─────────────────────────────────────────────

function getAllUsedPorts(): Set<number> {
  const data = registry.load();
  const used = new Set<number>();
  for (const sb of Object.values(data.sandboxes)) {
    if (!sb.mcp) continue;
    for (const entry of Object.values(sb.mcp)) {
      if (entry.port) used.add(entry.port);
    }
  }
  return used;
}

export function nextAvailablePort(): number | null {
  const used = getAllUsedPorts();
  for (let p = MCP_PORT_START; p <= MCP_PORT_END; p++) {
    if (!used.has(p)) return p;
  }
  return null;
}

function validatePort(port: number): void {
  if (port < MCP_PORT_START || port > MCP_PORT_END) {
    console.error(`  Port ${port} is outside the MCP range ${MCP_PORT_START}-${MCP_PORT_END}.`);
    process.exit(1);
  }
  if (getAllUsedPorts().has(port)) {
    console.error(`  Port ${port} is already in use by another MCP bridge.`);
    process.exit(1);
  }
}

// ── SSH into sandbox ────────────────────────────────────────────

interface SshExecResult {
  status: number;
  stdout: string;
  stderr: string;
}

/**
 * Run a shell command inside the sandbox via openshell's ssh-config.
 * Returns null when openshell or the ssh-config call fails — callers
 * should treat that as "sandbox unreachable, give up".
 */
function sshExec(sandboxName: string, command: string): SshExecResult | null {
  const openshell = resolveOpenshell();
  if (!openshell) return null;

  const sshConfigResult = spawnSync(openshell, ["sandbox", "ssh-config", sandboxName], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (sshConfigResult.status !== 0 || !sshConfigResult.stdout) return null;

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "nemoclaw-mcp-ssh-"));
  const confPath = path.join(tmpDir, "config");
  fs.writeFileSync(confPath, sshConfigResult.stdout, { mode: 0o600 });
  try {
    const result = spawnSync(
      "ssh",
      [
        "-T",
        "-F",
        confPath,
        "-o",
        "ConnectTimeout=10",
        "-o",
        "StrictHostKeyChecking=no",
        "-o",
        "UserKnownHostsFile=/dev/null",
        "-o",
        "LogLevel=ERROR",
        `openshell-${sandboxName}`,
        command,
      ],
      { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"], timeout: 30000 },
    );
    return {
      status: result.status ?? 1,
      stdout: (result.stdout || "").trim(),
      stderr: (result.stderr || "").trim(),
    };
  } finally {
    try {
      fs.unlinkSync(confPath);
      fs.rmdirSync(tmpDir);
    } catch {
      /* best effort */
    }
  }
}

// ── Egress rule approval ────────────────────────────────────────

function captureOpenshellRules(openshell: string, sandboxName: string): string {
  const result = spawnSync(openshell, ["rule", "get", sandboxName], {
    encoding: "utf-8",
    stdio: ["ignore", "pipe", "pipe"],
  });
  if (result.status !== 0) return "";
  return result.stdout || "";
}

function findPendingChunkIds(rulesOutput: string, exactEndpoint: string): string[] {
  const ids: string[] = [];
  const chunks = rulesOutput.split(/\n\s*Chunk:\s*/);
  for (const chunk of chunks) {
    if (!/Status:.*pending/i.test(chunk)) continue;
    const endpointsMatch = chunk.match(/Endpoints:\s*(.+)/);
    if (!endpointsMatch || endpointsMatch[1].trim() !== exactEndpoint) continue;
    const idMatch = chunk.match(
      /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/,
    );
    if (idMatch) ids.push(idMatch[1]);
  }
  return ids;
}

function endpointApproved(rulesOutput: string, exactEndpoint: string): boolean {
  const chunks = rulesOutput.split(/\n\s*Chunk:\s*/);
  return chunks.some((chunk) => {
    const ep = chunk.match(/Endpoints:\s*(.+)/);
    return ep != null && ep[1].trim() === exactEndpoint && /Status:.*approved/i.test(chunk);
  });
}

/**
 * Trigger a sandbox connection to host.docker.internal:port and approve the
 * resulting pending egress rule. Best-effort: prints a manual fallback
 * message if approval fails after a few attempts.
 */
export function approveEgressRule(sandboxName: string, port: number): void {
  const openshell = resolveOpenshell();
  if (!openshell) return;

  const exactEndpoint = `${MCP_HOST}:${port}`;

  // Trigger a connection so the egress proxy generates a pending rule.
  sshExec(sandboxName, `curl -s --max-time 3 http://${MCP_HOST}:${port} 2>/dev/null || true`);

  for (let attempt = 0; attempt < 3; attempt++) {
    const rules = captureOpenshellRules(openshell, sandboxName);
    if (rules) {
      const ids = findPendingChunkIds(rules, exactEndpoint);
      for (const id of ids) {
        const approve = spawnSync(
          openshell,
          ["rule", "approve", "--chunk-id", id, sandboxName],
          { encoding: "utf-8", stdio: ["ignore", "pipe", "pipe"] },
        );
        const out = `${approve.stdout || ""}${approve.stderr || ""}`;
        if (out && /approved/i.test(out)) {
          console.log(`  Egress rule approved for ${exactEndpoint}.`);
        }
      }

      const updated = captureOpenshellRules(openshell, sandboxName);
      if (updated && endpointApproved(updated, exactEndpoint)) return;
    }

    // Brief pause before retry — spawnSync sleep avoids importing setTimeout/await.
    spawnSync("sleep", ["1"]);
  }

  console.log(`  Note: egress rule for ${exactEndpoint} may need manual approval.`);
  console.log(`  Run: openshell rule get "${sandboxName}"`);
  console.log(`  Then: openshell rule approve --chunk-id <id> "${sandboxName}"`);
}

// ── mcporter bootstrap ──────────────────────────────────────────

/**
 * Ensure the sandbox has `mcporter` on PATH. Installs into /sandbox/.local
 * via npm if missing and appends a PATH export to .bash_profile so future
 * shells can resolve it.
 */
export function ensureMcporter(sandboxName: string): boolean {
  const check = sshExec(sandboxName, "command -v mcporter");
  if (check && check.status === 0 && check.stdout) return true;

  console.log("  Installing mcporter in sandbox...");
  sshExec(sandboxName, "npm install --prefix /sandbox/.local mcporter 2>&1");

  const profileLine = 'export PATH="/sandbox/.local/node_modules/.bin:$PATH"';
  // Single-quoted profileLine has no special chars; embed as-is.
  sshExec(
    sandboxName,
    `grep -qF '${profileLine}' /sandbox/.bash_profile 2>/dev/null || echo '${profileLine}' >> /sandbox/.bash_profile`,
  );

  const verify = sshExec(sandboxName, "mcporter --version");
  if (verify && verify.status === 0 && verify.stdout) {
    console.log(`  mcporter ${verify.stdout} installed.`);
    return true;
  }

  console.error("  Failed to install mcporter in sandbox.");
  return false;
}

// ── Proxy lifecycle ─────────────────────────────────────────────

interface SpawnedProxy {
  pid: number;
}

function spawnProxy(
  sandboxName: string,
  serverName: string,
  exe: string,
  cmdArgs: string[],
  envValues: Record<string, string>,
  port: number,
): SpawnedProxy {
  const dir = pidDir(sandboxName);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });

  const proxyArgs = ["--exe", exe, "--port", String(port)];
  for (const arg of cmdArgs) {
    proxyArgs.push("--arg", arg);
  }
  for (const v of Object.keys(envValues)) {
    proxyArgs.push("--env", v);
  }

  // Minimal env for the proxy — values come from stored config, not the host.
  const proxyEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH,
    HOME: process.env.HOME,
  };
  for (const [k, v] of Object.entries(envValues)) {
    proxyEnv[k] = v;
  }

  const logPath = path.join(dir, `mcp-${serverName}.log`);
  const logFd = fs.openSync(logPath, "a");
  const proc = spawn("node", [PROXY_SCRIPT, ...proxyArgs], {
    detached: true,
    stdio: ["ignore", logFd, logFd],
    env: proxyEnv,
  });
  proc.unref();
  fs.closeSync(logFd);

  if (!proc.pid) {
    throw new Error("Failed to spawn MCP proxy");
  }
  writePidFile(pidFile(sandboxName, serverName), proc.pid);
  return { pid: proc.pid };
}

function stopProxy(sandboxName: string, serverName: string): void {
  const file = pidFile(sandboxName, serverName);
  const runningPid = isRunning(file);
  if (runningPid) {
    try {
      process.kill(runningPid, "SIGTERM");
    } catch {
      /* already gone */
    }
  }
  try {
    fs.unlinkSync(file);
  } catch {
    /* no pid file */
  }
}

// ── Add ─────────────────────────────────────────────────────────

export function add(sandboxName: string, opts: AddOptions): void {
  const { name, command, args: cmdArgs = [], env = {}, port: requestedPort } = opts;

  if (!name) {
    console.error("  Name is required: nemoclaw <sb> mcp add --name <name> --command <cmd>");
    process.exit(1);
  }
  validateMcpName(name, "server name");

  if (!command) {
    console.error("  Command is required: --command <cmd>");
    process.exit(1);
  }

  const sandbox = registry.getSandbox(sandboxName);
  if (!sandbox) {
    console.error(`  Sandbox '${sandboxName}' not found.`);
    process.exit(1);
  }

  if (sandbox.mcp && sandbox.mcp[name]) {
    console.error(`  MCP server '${name}' already exists on sandbox '${sandboxName}'.`);
    console.error(`  Use 'nemoclaw ${sandboxName} mcp remove ${name}' first.`);
    process.exit(1);
  }

  const envNames = Object.keys(env);
  for (const v of envNames) {
    validateEnvName(v);
  }

  if (requestedPort !== undefined) validatePort(requestedPort);
  const port = requestedPort ?? nextAvailablePort();
  if (!port) {
    console.error(`  No available ports in range ${MCP_PORT_START}-${MCP_PORT_END}.`);
    process.exit(1);
  }

  console.log(`  Starting MCP proxy for '${name}' on port ${port}...`);
  let proxy: SpawnedProxy;
  try {
    proxy = spawnProxy(sandboxName, name, command, cmdArgs, env, port);
  } catch (err) {
    console.error(`  Failed to start proxy: ${(err as Error).message}`);
    process.exit(1);
  }
  console.log(`  Proxy started (PID ${proxy.pid}).`);

  console.log(`  Approving egress rule for ${MCP_HOST}:${port}...`);
  approveEgressRule(sandboxName, port);

  console.log("  Registering server in sandbox...");
  if (!ensureMcporter(sandboxName)) {
    console.error("  Could not bootstrap mcporter. Rolling back...");
    stopProxy(sandboxName, name);
    return;
  }

  // Server name is validated; port is an integer in MCP_PORT_START..MCP_PORT_END.
  const configResult = sshExec(
    sandboxName,
    `mcporter config add '${name}' --url 'http://${MCP_HOST}:${port}' --scope home 2>&1`,
  );
  const configOut = configResult ? `${configResult.stdout}\n${configResult.stderr}`.trim() : "";
  const configFailed =
    !configResult ||
    configResult.status !== 0 ||
    !configOut ||
    /error/i.test(configOut);
  if (configFailed) {
    console.error("  mcporter config add failed. Rolling back...");
    if (configOut) console.error(`  ${configOut}`);
    stopProxy(sandboxName, name);
    return;
  }

  const mcp: Record<string, McpBridgeEntry> = { ...(sandbox.mcp ?? {}) };
  mcp[name] = {
    command,
    args: cmdArgs,
    env,
    port,
    addedAt: new Date().toISOString(),
  };
  registry.updateSandbox(sandboxName, { mcp });

  console.log(`  MCP server '${name}' added to sandbox '${sandboxName}'.`);
}

// ── Remove ──────────────────────────────────────────────────────

export function remove(sandboxName: string, serverName: string): void {
  if (!serverName) {
    console.error("  Server name is required.");
    process.exit(1);
  }
  validateMcpName(serverName, "server name");

  const sandbox = registry.getSandbox(sandboxName);
  if (!sandbox || !sandbox.mcp || !sandbox.mcp[serverName]) {
    console.error(`  MCP server '${serverName}' not found on sandbox '${sandboxName}'.`);
    process.exit(1);
  }

  const file = pidFile(sandboxName, serverName);
  const runningPid = isRunning(file);
  stopProxy(sandboxName, serverName);
  if (runningPid) {
    console.log(`  Proxy stopped (PID ${runningPid}).`);
  }

  // Best-effort cleanup of the sandbox-side mcporter entry.
  sshExec(sandboxName, `mcporter config remove '${serverName}' 2>&1 || true`);

  const mcp = { ...sandbox.mcp };
  delete mcp[serverName];
  registry.updateSandbox(sandboxName, {
    mcp: Object.keys(mcp).length > 0 ? mcp : undefined,
  });

  console.log(`  MCP server '${serverName}' removed from sandbox '${sandboxName}'.`);
}

// ── List ────────────────────────────────────────────────────────

export function list(sandboxName: string): void {
  const sandbox = registry.getSandbox(sandboxName);
  if (!sandbox || !sandbox.mcp || Object.keys(sandbox.mcp).length === 0) {
    console.log("");
    console.log(`  No MCP bridges for sandbox '${sandboxName}'.`);
    console.log("");
    return;
  }

  console.log("");
  console.log(`  MCP Bridges for sandbox "${sandboxName}":`);
  console.log("");

  for (const [name, entry] of Object.entries(sandbox.mcp)) {
    const running = isRunning(pidFile(sandboxName, name));
    const marker = running ? "\x1b[32m●\x1b[0m" : "\x1b[31m○\x1b[0m";
    const status = running ? "" : "  (stopped)";
    const envKeys = Object.keys(entry.env || {});
    const envStr = envKeys.length > 0 ? `env: ${envKeys.join(", ")}` : "env: (none)";
    const cmdDisplay = [entry.command, ...(entry.args || [])].join(" ");
    console.log(
      `    ${marker} ${name.padEnd(14)} :${entry.port}  ${cmdDisplay.slice(0, 45).padEnd(45)}  ${envStr}${status}`,
    );
  }
  console.log("");
}

// ── Restart ─────────────────────────────────────────────────────

export function restart(sandboxName: string, serverName?: string): void {
  if (serverName) validateMcpName(serverName, "server name");
  const sandbox = registry.getSandbox(sandboxName);
  if (!sandbox || !sandbox.mcp) {
    console.log("  No MCP bridges to restart.");
    return;
  }

  const targets: Record<string, McpBridgeEntry | undefined> = serverName
    ? { [serverName]: sandbox.mcp[serverName] }
    : sandbox.mcp;

  for (const [name, entry] of Object.entries(targets)) {
    if (!entry) {
      console.error(`  MCP server '${name}' not found.`);
      continue;
    }

    console.log(`  Restarting '${name}'...`);
    stopProxy(sandboxName, name);

    let proxy: SpawnedProxy;
    try {
      proxy = spawnProxy(
        sandboxName,
        name,
        entry.command,
        entry.args ?? [],
        entry.env ?? {},
        entry.port,
      );
    } catch (err) {
      console.error(`    Failed to start proxy: ${(err as Error).message}`);
      continue;
    }

    approveEgressRule(sandboxName, entry.port);
    console.log(`    Started (PID ${proxy.pid}, port ${entry.port}).`);
  }
}

// ── CLI argument parsing ────────────────────────────────────────

export interface ParsedAddArgs {
  name: string;
  command: string;
  args: string[];
  env: Record<string, string>;
  port?: number;
}

/**
 * Parse `mcp add` flags. Adopts the same `-e KEY=VALUE` shape as Claude
 * Code's `claude mcp add` so users can copy-paste configurations:
 *
 *   nemoclaw <sb> mcp add --name github -e GITHUB_TOKEN=$TOKEN \
 *     --command "npx @modelcontextprotocol/server-github"
 *
 * The bridge stores env values inline in the registry (mode-600 file)
 * rather than reading them from the host environment at restart time.
 */
export function parseAddArgs(argv: string[]): ParsedAddArgs {
  const out: ParsedAddArgs = { name: "", command: "", args: [], env: {} };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === "--name") {
      out.name = argv[++i] ?? "";
    } else if (flag === "--command") {
      out.command = argv[++i] ?? "";
    } else if (flag === "--port") {
      const raw = argv[++i] ?? "";
      const parsed = Number.parseInt(raw, 10);
      if (!Number.isFinite(parsed)) {
        console.error(`  Invalid --port value: ${raw}`);
        process.exit(1);
      }
      out.port = parsed;
    } else if (flag === "-e" || flag === "--env") {
      const pair = argv[++i] ?? "";
      const eq = pair.indexOf("=");
      if (eq <= 0) {
        console.error(`  --env expects KEY=VALUE (got '${pair}').`);
        process.exit(1);
      }
      const key = pair.slice(0, eq);
      const value = pair.slice(eq + 1);
      out.env[key] = value;
    } else if (flag === "--arg") {
      out.args.push(argv[++i] ?? "");
    } else if (flag && !flag.startsWith("--") && !out.command) {
      // Allow `mcp add <name> -- <command> [args...]` legacy form when
      // -- separator is used.
      out.command = flag;
    } else if (flag === "--") {
      // Everything after -- is the command + args
      const rest = argv.slice(i + 1);
      if (rest.length > 0) {
        out.command = rest[0];
        out.args.push(...rest.slice(1));
      }
      break;
    } else if (flag) {
      console.error(`  Unknown flag: ${flag}`);
      process.exit(1);
    }
  }
  return out;
}

// ── Top-level dispatch ──────────────────────────────────────────

/**
 * Dispatch `nemoclaw <sandbox> mcp <subcommand> [args]`. Centralised here
 * so src/nemoclaw.ts only has to forward `actionArgs` plus the sandbox name.
 */
export function dispatch(sandboxName: string, actionArgs: string[]): void {
  const sub = actionArgs[0];
  const rest = actionArgs.slice(1);

  switch (sub) {
    case "add": {
      const opts = parseAddArgs(rest);
      add(sandboxName, opts);
      break;
    }
    case "remove": {
      const target = rest[0] ?? "";
      remove(sandboxName, target);
      break;
    }
    case "list":
    case undefined:
    case "":
      list(sandboxName);
      break;
    case "restart":
      restart(sandboxName, rest[0]);
      break;
    default:
      console.error(`  Unknown mcp subcommand: ${sub}`);
      console.error("  Usage: nemoclaw <name> mcp <add|remove|list|restart> [args]");
      console.error(
        "    add --name <id> --command <cmd> [-e KEY=VALUE ...] [--port PORT]",
      );
      console.error("    remove <id>");
      console.error("    list");
      console.error("    restart [<id>]");
      process.exit(1);
  }
}
