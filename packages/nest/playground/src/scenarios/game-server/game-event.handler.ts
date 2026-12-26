import { Injectable } from "@nestjs/common";
import { OnStateChange } from "@usex/raft-nestjs";
import { GameServerService } from "./game-server.service";
import { LoggerService } from "../../shared/services/logger.service";

@Injectable()
export class GameEventHandler {
  constructor(
    private readonly gameServerService: GameServerService,
    private readonly logger: LoggerService,
  ) {}

  @OnStateChange()
  handleStateChange(data: { from: string; to: string }) {
    this.logger.warn(
      `Game server node state changed from ${data.from} to ${data.to}`,
      "GameEventHandler",
    );

    if (data.to === "leader") {
      this.gameServerService.getStats().then((stats) => {
        this.logger.log(
          `New leader game server stats: ${stats.totalGames} games, ${stats.activePlayers} active players`,
          "GameEventHandler",
        );
      });
    }
  }
}
