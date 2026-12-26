import { expect, test } from "bun:test";
import { PrometheusMetrics } from "../../packages/raft/src/monitoring/prometheus-metrics";
import dashboard from "./grafana.json";

test("Grafana panels use exported series and the selected cluster", async () => {
  const text = await new PrometheusMetrics().getMetrics();
  const metrics = new Set(
    [...text.matchAll(/^# TYPE (\w+)/gm)].map((m) => m[1]),
  );
  expect(new Set(dashboard.panels.map((p) => p.id)).size).toBe(8);
  for (const panel of dashboard.panels) {
    const expr = panel.targets[0]!.expr;
    expect(expr).toMatch(/\$\{cluster:regex\}/);
    const series = expr
      .match(/(\w+)\{/g)!
      .find((name) => name.startsWith("raft_") || name.startsWith("system_"))!;
    expect(metrics.has(series.slice(0, -1).replace(/_bucket$/, ""))).toBe(true);
  }
});

test.skipIf(!process.env.RAFT_TEST_GRAFANA)(
  "imports all panels into disposable Grafana",
  async () => {
    const password = crypto.randomUUID();
    function docker(...args: string[]) {
      const result = Bun.spawnSync(["docker", ...args]);
      if (result.exitCode) throw new Error(result.stderr.toString());
      return result.stdout.toString().trim();
    }
    const id = docker(
      "run",
      "--rm",
      "-d",
      "-p",
      "127.0.0.1::3000",
      "-e",
      `GF_SECURITY_ADMIN_PASSWORD=${  password}`,
      "-e",
      "GF_ANALYTICS_REPORTING_ENABLED=false",
      "-e",
      "GF_ANALYTICS_CHECK_FOR_UPDATES=false",
      "-e",
      "GF_PLUGINS_PREINSTALL_DISABLED=true",
      "grafana/grafana:12.3.0",
    );
    try {
      const url = `http://${  docker("port", id, "3000/tcp")}`;
      for (let i = 0; i < 30; i++) {
        if ((await fetch(`${url  }/api/health`).catch(() => null))?.ok) break;
        await Bun.sleep(500);
      }
      const headers = {
        Authorization: `Basic ${  btoa(`admin:${  password}`)}`,
        "Content-Type": "application/json",
      };
      const result = await fetch(`${url  }/api/dashboards/db`, {
        method: "POST",
        headers,
        body: JSON.stringify({ dashboard }),
      });
      expect(result.ok).toBe(true);
      const response = await fetch(
        `${url  }/api/dashboards/uid/${  dashboard.uid}`,
        { headers },
      );
      const data = (await response.json()) as { dashboard: typeof dashboard };
      expect(data.dashboard.panels).toHaveLength(8);
    } finally {
      docker("rm", "-f", id);
    }
  },
  30000,
);
