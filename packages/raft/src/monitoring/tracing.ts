import {
  trace,
  SpanStatusCode,
  SpanKind,
  ROOT_CONTEXT,
  defaultTextMapSetter,
  defaultTextMapGetter,
  context,
} from "@opentelemetry/api";
import type { Span } from "@opentelemetry/api";
import { W3CTraceContextPropagator } from "@opentelemetry/core";
import type { RaftConfiguration } from "../types";

const propagator = new W3CTraceContextPropagator();

export async function traceRpc<T>(
  config: RaftConfiguration,
  peer: string,
  method: string,
  incoming: { traceparent?: string } | undefined,
  run: (headers: { traceparent?: string }) => Promise<T>,
): Promise<T> {
  const { tracer } = config;
  if (!tracer) return run({});
  let span: Span | undefined;
  const carrier: Record<string, string> = {};
  try {
    const header = incoming?.traceparent;
    const parent = incoming
      ? propagator.extract(
          ROOT_CONTEXT,
          typeof header === "string" && header.length <= 256
            ? { traceparent: header }
            : {},
          defaultTextMapGetter,
        )
      : context.active();
    span = tracer.startSpan(
      `raft.${  method}`,
      {
        kind: incoming ? SpanKind.SERVER : SpanKind.CLIENT,
        attributes: {
          "raft.cluster": config.clusterId,
          "raft.node": config.nodeId,
          "raft.peer": peer,
        },
      },
      parent,
    );
    if (!incoming)
      propagator.inject(
        trace.setSpan(parent, span),
        carrier,
        defaultTextMapSetter,
      );
  } catch {
    // Faulty instrumentation must never retry or prevent consensus RPCs.
  }
  try {
    const headers = carrier.traceparent
      ? { traceparent: carrier.traceparent }
      : {};
    return await (span
      ? context.with(
          trace.setSpan(context.active(), span),
          run,
          undefined,
          headers,
        )
      : run(headers));
  } catch (error) {
    try {
      span?.setStatus({ code: SpanStatusCode.ERROR });
    } catch {}
    throw error;
  } finally {
    try {
      span?.end();
    } catch {}
  }
}
