import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { performance } from "node:perf_hooks";
import { LatencyHistogram } from "../runtime/performance-metrics.js";

const exact = [
  "/v1/health", "/v1/sources", "/v1/sources/status",
  "/v1/techint/summary", "/v1/techint/measurement-catalog", "/v1/techint/measurements",
  "/v1/techint/distributions", "/v1/techint/coverage", "/v1/techint/comparison", "/v1/techint/records",
  "/v1/techint/changes", "/v1/techint/routing/status", "/v1/techint/routing/buckets",
  "/v1/techint/discovery", "/v1/techint/convergence", "/v1/techint/discovery/new-entities",
  "/v1/techint/discovery/composition", "/v1/techint/discovery/top-movers", "/v1/techint/geography/map",
  "/v1/ops/health", "/v1/ops/performance",
] as const;
const templated = [
  "/v1/techint/entities/:key", "/v1/techint/entities/:key/related-records",
  "/v1/techint/entities/:key/lineage", "/v1/techint/entities/:key/geography",
  "/v1/techint/entities/:key/infrastructure-context", "/v1/techint/provenance/measurement/:id",
] as const;
export const API_PERFORMANCE_ROUTES = [...exact, ...templated, "OTHER"] as const;
const labels = API_PERFORMANCE_ROUTES;
type Route = typeof labels[number];
const exactSet = new Set<string>(exact);

export function apiPerformanceRoute(pathname: string): Route {
  if (exactSet.has(pathname)) return pathname as typeof exact[number];
  const entityMatch = pathname.match(/^\/v1\/techint\/entities\/[^/]+\/(related-records|lineage|geography|infrastructure-context)$/u);
  if (entityMatch) return `/v1/techint/entities/:key/${entityMatch[1]}` as Route;
  if (pathname.startsWith("/v1/techint/entities/")) return "/v1/techint/entities/:key";
  if (pathname.startsWith("/v1/techint/provenance/measurement/")) return "/v1/techint/provenance/measurement/:id";
  return "OTHER";
}

function routeCounters() {
  return {
    started: 0, finished: 0, aborted: 0,
    statuses: { success2xx: 0, unauthorized401: 0, forbidden403: 0, rateLimited429: 0, other4xx: 0, server5xx: 0, other: 0 },
    completed: new LatencyHistogram(), successful: new LatencyHistogram(),
  };
}

export class ApiPerformanceTelemetry {
  private readonly epoch = randomUUID();
  private readonly startedAt = new Date().toISOString();
  private readonly startMs: number;
  private readonly routes = new Map(labels.map((label) => [label, routeCounters()]));
  constructor(private readonly clock: () => number = () => performance.now()) { this.startMs = clock(); }

  observe(pathname: string, response: Pick<ServerResponse, "once" | "statusCode" | "writableFinished">): void {
    const counters = this.routes.get(apiPerformanceRoute(pathname));
    if (!counters) return;
    counters.started++;
    const started = this.clock();
    let settled = false;
    const finish = (completed: boolean) => {
      if (settled) return;
      settled = true;
      if (!completed) { counters.aborted++; return; }
      counters.finished++;
      const elapsed = Math.max(0, this.clock() - started);
      const status = response.statusCode;
      counters.completed.observe(elapsed);
      if (status >= 200 && status < 300) { counters.statuses.success2xx++; counters.successful.observe(elapsed); }
      else if (status === 401) counters.statuses.unauthorized401++;
      else if (status === 403) counters.statuses.forbidden403++;
      else if (status === 429) counters.statuses.rateLimited429++;
      else if (status >= 400 && status < 500) counters.statuses.other4xx++;
      else if (status >= 500 && status < 600) counters.statuses.server5xx++;
      else counters.statuses.other++;
    };
    response.once("finish", () => finish(true));
    response.once("close", () => finish(response.writableFinished));
  }

  snapshot() {
    return {
      schemaVersion: "NODE8P_API_PERFORMANCE_V1",
      processEpoch: this.epoch, startedAt: this.startedAt,
      elapsedSinceStartMs: Math.max(0, this.clock() - this.startMs),
      routes: [...this.routes].map(([route, counters]) => ({
        route, started: counters.started, finished: counters.finished, aborted: counters.aborted,
        inFlight: counters.started - counters.finished - counters.aborted,
        statuses: { ...counters.statuses },
        completed: counters.completed.snapshot(), successful: counters.successful.snapshot(),
      })),
    };
  }
}
