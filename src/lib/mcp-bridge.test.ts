// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import { describe, expect, it } from "vitest";

// Import from compiled dist/ so coverage is attributed correctly.
import {
  MCP_HOST,
  MCP_PORT_END,
  MCP_PORT_START,
  parseAddArgs,
} from "../../dist/lib/mcp-bridge";

describe("mcp-bridge constants", () => {
  it("uses host.docker.internal so the sandbox can reach the host proxy", () => {
    expect(MCP_HOST).toBe("host.docker.internal");
  });

  it("reserves a 100-port range (3100-3199) for proxies", () => {
    expect(MCP_PORT_START).toBe(3100);
    expect(MCP_PORT_END).toBe(3199);
    expect(MCP_PORT_END - MCP_PORT_START + 1).toBe(100);
  });
});

describe("parseAddArgs", () => {
  it("parses --name and --command", () => {
    const opts = parseAddArgs([
      "--name",
      "github",
      "--command",
      "npx @modelcontextprotocol/server-github",
    ]);
    expect(opts.name).toBe("github");
    expect(opts.command).toBe("npx @modelcontextprotocol/server-github");
    expect(opts.args).toEqual([]);
    expect(opts.env).toEqual({});
    expect(opts.port).toBeUndefined();
  });

  it("parses -e KEY=VALUE pairs into env", () => {
    const opts = parseAddArgs([
      "--name",
      "gh",
      "--command",
      "x",
      "-e",
      "GITHUB_TOKEN=abc123",
      "-e",
      "API_BASE=https://api.example.com",
    ]);
    expect(opts.env).toEqual({
      GITHUB_TOKEN: "abc123",
      API_BASE: "https://api.example.com",
    });
  });

  it("treats --env as an alias for -e", () => {
    const opts = parseAddArgs(["--name", "n", "--command", "c", "--env", "K=v"]);
    expect(opts.env).toEqual({ K: "v" });
  });

  it("preserves '=' inside the value", () => {
    const opts = parseAddArgs(["--name", "n", "--command", "c", "-e", "URL=foo=bar=baz"]);
    expect(opts.env).toEqual({ URL: "foo=bar=baz" });
  });

  it("parses --port as an integer", () => {
    const opts = parseAddArgs(["--name", "n", "--command", "c", "--port", "3105"]);
    expect(opts.port).toBe(3105);
  });

  it("collects --arg into the args array", () => {
    const opts = parseAddArgs([
      "--name",
      "n",
      "--command",
      "node",
      "--arg",
      "server.js",
      "--arg",
      "--flag",
    ]);
    expect(opts.args).toEqual(["server.js", "--flag"]);
  });

  it("treats everything after '--' as command + args", () => {
    const opts = parseAddArgs([
      "--name",
      "n",
      "--",
      "node",
      "server.js",
      "--port",
      "9999",
    ]);
    expect(opts.command).toBe("node");
    expect(opts.args).toEqual(["server.js", "--port", "9999"]);
  });
});
