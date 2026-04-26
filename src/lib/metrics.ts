// SPDX-FileCopyrightText: Copyright (c) 2026 NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

import fs from "node:fs";
import os from "node:os";
import path from "node:path";

import { ensureConfigDir } from "./config-io";

export type MetricEventName =
  | "onboard_start"
  | "onboard_complete"
  | "sandbox_connect"
  | "sandbox_destroy"
  | "policy_apply";

export type MetricStatus = "success" | "failed";

export interface MetricEvent {
  time: string;
  event: MetricEventName;
  sandbox?: string;
  command?: string;
  status?: MetricStatus;
  data?: Record<string, string | number | boolean | null>;
}

export interface MetricReadResult {
  events: MetricEvent[];
  invalidLines: number;
}

export interface MetricSummary {
  events: MetricEvent[];
  totalEvents: number;
  invalidLines: number;
  firstEventTime: string | null;
  lastEventTime: string | null;
  eventCounts: Record<string, number>;
  sandboxCounts: Record<string, number>;
  statusCounts: Record<string, number>;
  sandbox?: string;
}

export function getMetricsFile(home = process.env.HOME || os.homedir()): string {
  return path.join(home || "/tmp", ".nemoclaw", "metrics.jsonl");
}

function isMetricEvent(value: unknown): value is MetricEvent {
  if (typeof value !== "object" || value === null) return false;
  const candidate = value as Partial<MetricEvent>;
  return typeof candidate.time === "string" && typeof candidate.event === "string";
}

function increment(counts: Record<string, number>, key: string): void {
  counts[key] = (counts[key] ?? 0) + 1;
}

export function recordMetricEvent(
  event: MetricEventName,
  options: Omit<Partial<MetricEvent>, "event" | "time"> = {},
): boolean {
  const entry: MetricEvent = {
    time: new Date().toISOString(),
    event,
    ...options,
  };

  try {
    const filePath = getMetricsFile();
    ensureConfigDir(path.dirname(filePath));
    fs.appendFileSync(filePath, `${JSON.stringify(entry)}\n`, { mode: 0o600 });
    return true;
  } catch {
    return false;
  }
}

export function readMetricEvents(filePath = getMetricsFile()): MetricReadResult {
  let text = "";
  try {
    text = fs.readFileSync(filePath, "utf8");
  } catch {
    return { events: [], invalidLines: 0 };
  }

  const events: MetricEvent[] = [];
  let invalidLines = 0;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      const parsed = JSON.parse(trimmed);
      if (isMetricEvent(parsed)) {
        events.push(parsed);
      } else {
        invalidLines++;
      }
    } catch {
      invalidLines++;
    }
  }
  return { events, invalidLines };
}

export function resetMetricEvents(filePath = getMetricsFile()): void {
  ensureConfigDir(path.dirname(filePath));
  fs.writeFileSync(filePath, "", { mode: 0o600 });
}

export function summarizeMetricEvents(
  readResult: MetricReadResult,
  sandbox?: string,
): MetricSummary {
  const events = sandbox
    ? readResult.events.filter((event) => event.sandbox === sandbox)
    : [...readResult.events];
  const eventCounts: Record<string, number> = {};
  const sandboxCounts: Record<string, number> = {};
  const statusCounts: Record<string, number> = {};

  for (const event of events) {
    increment(eventCounts, event.event);
    if (event.sandbox) increment(sandboxCounts, event.sandbox);
    if (event.status) increment(statusCounts, event.status);
  }

  return {
    events,
    totalEvents: events.length,
    invalidLines: readResult.invalidLines,
    firstEventTime: events[0]?.time ?? null,
    lastEventTime: events.at(-1)?.time ?? null,
    eventCounts,
    sandboxCounts,
    statusCounts,
    sandbox,
  };
}

function formatCounts(counts: Record<string, number>, emptyLabel: string): string[] {
  const entries = Object.entries(counts).sort(([a], [b]) => a.localeCompare(b));
  if (entries.length === 0) return [`    ${emptyLabel}`];
  return entries.map(([key, count]) => `    ${key.padEnd(24)} ${count}`);
}

function displayPath(filePath: string): string {
  const home = process.env.HOME || os.homedir();
  const relative = path.relative(home, filePath);
  if (relative && !relative.startsWith("..") && !path.isAbsolute(relative)) {
    return path.join("~", relative);
  }
  return filePath;
}

export function formatMetricSummary(summary: MetricSummary, filePath = getMetricsFile()): string {
  const lines: string[] = [];
  const title = summary.sandbox
    ? `NemoClaw stats for sandbox '${summary.sandbox}'`
    : "NemoClaw stats";

  lines.push("");
  lines.push(`  ${title}`);
  lines.push(`    Source: ${displayPath(filePath)}`);

  if (summary.totalEvents === 0) {
    lines.push(
      summary.sandbox
        ? `    No metrics recorded for sandbox '${summary.sandbox}'.`
        : "    No metrics recorded yet.",
    );
    if (summary.invalidLines > 0) {
      lines.push(`    Ignored malformed lines: ${summary.invalidLines}`);
    }
    lines.push("");
    return lines.join("\n");
  }

  lines.push(`    Events: ${summary.totalEvents}`);
  lines.push(`    First:  ${summary.firstEventTime ?? "unknown"}`);
  lines.push(`    Last:   ${summary.lastEventTime ?? "unknown"}`);
  if (summary.invalidLines > 0) {
    lines.push(`    Ignored malformed lines: ${summary.invalidLines}`);
  }

  lines.push("");
  lines.push("  Events by type:");
  lines.push(...formatCounts(summary.eventCounts, "none"));

  lines.push("");
  lines.push("  Events by status:");
  lines.push(...formatCounts(summary.statusCounts, "none"));

  if (!summary.sandbox) {
    lines.push("");
    lines.push("  Sandbox activity:");
    lines.push(...formatCounts(summary.sandboxCounts, "none"));
  }

  lines.push("");
  return lines.join("\n");
}
