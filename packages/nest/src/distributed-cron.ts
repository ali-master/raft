import { SetMetadata, Logger, Injectable, Inject } from "@nestjs/common";
import { MetadataScanner, DiscoveryService } from "@nestjs/core";
import { CronJob } from "cron";
import { RaftState  } from "@usex/raft";
import type {RaftNode} from "@usex/raft";
import { RaftCoordination } from "./services";
import { RAFT_NODE } from "./constants";

const metadata = Symbol("distributedCron");
interface Schedule {
  expression: string;
  name: string;
  timeZone: string;
}
export function DistributedCron(
  expression: string,
  options: { name?: string; timeZone?: string } = {},
): MethodDecorator {
  return (target, key, descriptor) => {
    const name =
      options.name ?? [target.constructor.name, String(key)].join(".");
    if (!name) throw new TypeError("Cron job name required");
    SetMetadata(metadata, {
      name,
      expression,
      timeZone: options.timeZone ?? "UTC",
    })(target, key, descriptor);
  };
}

@Injectable()
export class DistributedCronRegistry {
  private readonly jobs = new Map<string, CronJob>();
  private readonly logger = new Logger("DistributedCron");
  constructor(
    @Inject(DiscoveryService) private readonly discovery: DiscoveryService,
    @Inject(RAFT_NODE) private readonly node: RaftNode,
    @Inject(RaftCoordination) private readonly service: RaftCoordination,
  ) {}
  onApplicationBootstrap() {
    const scanner = new MetadataScanner();
    const wrappers = [
      ...this.discovery.getProviders(),
      ...this.discovery.getControllers(),
    ];
    for (const instance of new Set(wrappers.map((w) => w.instance))) {
      if (!instance || typeof instance !== "object") continue;
      const prototype = Object.getPrototypeOf(instance);
      if (!prototype) continue;
      for (const key of scanner.getAllMethodNames(prototype)) {
        const handler = instance[key];
        if (typeof handler !== "function") continue;
        const schedule = Reflect.getMetadata(metadata, handler) as
          Schedule | undefined;
        if (!schedule) continue;
        const { name, expression, timeZone } = schedule;
        if (this.jobs.has(name))
          throw new Error(`Duplicate distributed job ${  name}`);
        let slot: number;
        const job: CronJob = CronJob.from({
          cronTime: expression,
          timeZone,
          waitForCompletion: true,
          onTick: async () => {
            const current = slot;
            slot = job.nextDate().toMillis();
            if (
              !this.node.isRunning() ||
              this.node.getState() !== RaftState.LEADER
            )
              return;
            try {
              await this.service.runScheduled(name, current, () =>
                handler.call(instance),
              );
            } finally {
              // Cron skips ticks while the previous invocation is still running.
              slot = job.nextDate().toMillis();
            }
          },
          errorHandler: (error) => this.logger.error(error),
        });
        slot = job.nextDate().toMillis();
        this.jobs.set(name, job);
      }
    }
    for (const job of this.jobs.values()) job.start();
  }
  async onModuleDestroy() {
    await Promise.all([...this.jobs.values()].map((job) => job.stop()));
    this.jobs.clear();
  }
}
