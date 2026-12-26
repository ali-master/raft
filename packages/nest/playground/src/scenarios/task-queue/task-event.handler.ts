import { Injectable } from "@nestjs/common";
import { OnStateChange } from "@usex/raft-nestjs";
import { TaskQueueService } from "./task-queue.service";
import { LoggerService } from "../../shared/services/logger.service";

@Injectable()
export class TaskEventHandler {
  constructor(
    private readonly taskQueueService: TaskQueueService,
    private readonly logger: LoggerService,
  ) {}

  @OnStateChange()
  handleStateChange(data: { from: string; to: string }) {
    this.logger.warn(
      `Task queue node state changed from ${data.from} to ${data.to}`,
      "TaskEventHandler",
    );

    if (data.to === "leader") {
      this.taskQueueService.getQueueStats().then((stats) => {
        this.logger.log(
          `New leader task queue stats: ${stats.totalTasks} total tasks`,
          "TaskEventHandler",
        );

        Object.entries(stats.tasksByStatus).forEach(([status, count]) => {
          this.logger.log(`  ${status}: ${count}`, "TaskEventHandler");
        });
      });
    }
  }
}
