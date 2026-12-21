import type {
  Attributes,
  Counter,
  Gauge,
  Histogram,
  Meter,
} from "@opentelemetry/api";

import type { FailureClass } from "./failure-taxonomy.js";
import type { AttributeConstraint, MetricDef } from "./metric-def.js";

export class InstrumentationContractError extends Error {}

const bucketNames = new Set<string>();

export function registerBucket(name: string): void {
  bucketNames.add(name);
}

function validateAttributes(
  metric: MetricDef,
  attributes: Attributes = {},
): Attributes {
  const declared = metric.attributeConstraints;
  for (const key of Object.keys(attributes)) {
    if (!(key in declared))
      throw new InstrumentationContractError(`${metric.name}: undeclared attribute ${key}`);
  }
  for (const key of metric.requiredAttributes) {
    if (!(key in attributes))
      throw new InstrumentationContractError(`${metric.name}: missing attribute ${key}`);
  }
  for (const [key, value] of Object.entries(attributes)) {
    const constraint = declared[key] as AttributeConstraint;
    if (constraint instanceof Set && !constraint.has(String(value))) {
      throw new InstrumentationContractError(
        `${metric.name}: ${key}=${String(value)} is outside its closed set`,
      );
    }
    if (typeof constraint === "string") {
      const name = constraint.slice("bucket:".length);
      if (!bucketNames.has(name))
        throw new InstrumentationContractError(`${metric.name}: unknown bucket ${name}`);
    }
  }
  return attributes;
}

export class MetricEmitter {
  private readonly instruments = new Map<string, Counter | Gauge | Histogram>();

  private diagnostic?: Counter;

  constructor(private readonly meter: Meter, private readonly strict = true) {}

  private guard(operation: () => void): void {
    try {
      operation();
    } catch (error) {
      if (this.strict) throw error;
      // Fixed labels only; never report raw errors or recurse through the emitter.
      try {
        this.diagnostic ??= this.meter.createCounter("app.instrumentation.violation", {
          unit: "{event}",
          description: "Metric emissions discarded due to instrumentation errors.",
        });
        this.diagnostic.add(1, {
          reason: error instanceof InstrumentationContractError ? "contract" : "sdk",
        });
      } catch {
        // A broken diagnostic sink must not change business outcomes.
      }
    }
  }

  private instrument(metric: MetricDef): Counter | Gauge | Histogram {
    const existing = this.instruments.get(metric.name);
    if (existing) return existing;
    if (metric.deprecated)
      throw new InstrumentationContractError(`${metric.name} was replaced by ${metric.replacedBy}`);
    const instrument =
      metric.kind === "counter"
        ? this.meter.createCounter(metric.name, metric)
        : metric.kind === "gauge"
          ? this.meter.createGauge(metric.name, metric)
          : this.meter.createHistogram(metric.name, metric);
    this.instruments.set(metric.name, instrument);
    return instrument;
  }

  counter(metric: MetricDef, value = 1, attributes: Attributes = {}): void {
    this.guard(() => {
      if (metric.kind !== "counter")
        throw new InstrumentationContractError("counter requires a counter MetricDef");
      if (value < 0) throw new InstrumentationContractError("Monotonic counters cannot decrease");
      (this.instrument(metric) as Counter).add(
        value,
        validateAttributes(metric, attributes),
      );
    });
  }

  gauge(metric: MetricDef, value: number, attributes: Attributes = {}): void {
    this.guard(() => {
      if (metric.kind !== "gauge")
        throw new InstrumentationContractError("gauge requires a gauge MetricDef");
      (this.instrument(metric) as Gauge).record(
        value,
        validateAttributes(metric, attributes),
      );
    });
  }

  histogram(
    metric: MetricDef,
    value: number,
    attributes: Attributes = {},
  ): void {
    this.guard(() => {
      if (metric.kind !== "histogram")
        throw new InstrumentationContractError("histogram requires a histogram MetricDef");
      (this.instrument(metric) as Histogram).record(
        value,
        validateAttributes(metric, attributes),
      );
    });
  }

  latency(
    metric: MetricDef,
    durationSeconds: number,
    attributes: Attributes = {},
  ): void {
    this.guard(() => {
      if (metric.kind !== "histogram" || metric.unit !== "s") {
        throw new InstrumentationContractError("latency requires a seconds-based histogram");
      }
      if (durationSeconds < 0) throw new InstrumentationContractError("Duration cannot be negative");
      this.histogram(metric, durationSeconds, attributes);
    });
  }

  failure(
    metric: MetricDef,
    failureClass: FailureClass,
    attributes: Attributes = {},
  ): void {
    this.guard(() => {
      this.counter(metric, 1, { ...attributes, "failure.class": failureClass });
    });
  }
}
