import { Injectable } from "@nestjs/common";
import {
  OnLogReplicated,
  OnStateChange,
  OnLeaderElected,
} from "@usex/raft-nestjs";
import { LockService, LockOperation } from "./lock-service.service";
import { LoggerService } from "../../shared/services/logger.service";
import { MetricsService } from "../../shared/services/metrics.service";

@Injectable()
export class LockEventHandler {
  constructor(
    private readonly lockService: LockService,
    private readonly logger: LoggerService,
    private readonly metrics: MetricsService,
  ) {}

  @OnLogReplicated()
  handleLogReplicated(entry: any) {
    if (this.isLockOperation(entry.data.commandPayload)) {
      this.logger.debug(
        `Observed lock proposal: ${entry.data.commandPayload.type} ${entry.data.commandPayload.resource}`,
        "LockEventHandler",
      );

      this.metrics.incrementCounter("lock_operations_replicated_total", {
        node: process.env.NODE_ID || "unknown",
        type: entry.data.commandPayload.type,
      });
    }
  }

  @OnStateChange()
  handleStateChange(data: { from: string; to: string }) {
    this.logger.warn(
      `Lock service node state changed from ${data.from} to ${data.to}`,
      "LockEventHandler",
    );

    if (data.to === "leader") {
      this.lockService.getStats().then((stats) => {
        this.logger.log(
          `New leader lock stats: ${stats.activeLocks} active locks`,
          "LockEventHandler",
        );
      });
    }
  }

  @OnLeaderElected()
  handleLeaderElected(data: { leaderId: string }) {
    this.logger.log(
      `New lock service leader: ${data.leaderId}`,
      "LockEventHandler",
    );
  }

  private isLockOperation(data: any): data is LockOperation {
    return (
      data &&
      typeof data.type === "string" &&
      ["ACQUIRE", "RELEASE", "RENEW", "EXPIRE"].includes(data.type) &&
      typeof data.resource === "string" &&
      typeof data.timestamp === "number"
    );
  }
}
