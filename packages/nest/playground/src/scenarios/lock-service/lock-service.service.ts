import { randomUUID } from "node:crypto";
import {
  Injectable,
  BadRequestException,
  ConflictException,
} from "@nestjs/common";
import { RaftService } from "@usex/raft-nestjs";
import { EventBusService } from "../../shared/services/event-bus.service";
import { MetricsService } from "../../shared/services/metrics.service";
import { LoggerService } from "../../shared/services/logger.service";

export interface Lock {
  acquisitionId?: string;
  resource: string;
  owner: string;
  acquiredAt: Date;
  expiresAt?: Date;
  ttl?: number;
  metadata?: any;
  renewCount: number;
}

export interface LockOperation {
  acquisitionId?: string;
  type: "ACQUIRE" | "RELEASE" | "RENEW" | "EXPIRE";
  resource: string;
  owner?: string;
  ttl?: number;
  metadata?: any;
  timestamp: number;
}

export interface LockRequest {
  resource: string;
  owner: string;
  ttl?: number;
  metadata?: any;
}

@Injectable()
export class LockService {
  private locks = new Map<string, Lock>();
  private locksByOwner = new Map<string, Set<string>>();
  private readonly nodeId: string;
  private expirationInterval: NodeJS.Timeout;

  constructor(
    private readonly raftService: RaftService,
    private readonly eventBus: EventBusService,
    private readonly metrics: MetricsService,
    private readonly logger: LoggerService,
  ) {
    this.nodeId = process.env.NODE_ID || "unknown";
    this.startExpirationChecker();
  }

  async acquireLock(request: LockRequest): Promise<Lock> {
    if (!this.raftService.isLeader()) {
      throw new BadRequestException(
        `Only leader can manage locks. Current leader: ${this.raftService.getLeaderId()}`,
      );
    }

    // Check if lock already exists
    const existingLock = this.locks.get(request.resource);
    if (
      existingLock &&
      (!existingLock.expiresAt || existingLock.expiresAt > new Date())
    ) {
      throw new ConflictException(
        `Resource ${request.resource} is already locked by ${existingLock.owner}`,
      );
    }

    const operation: LockOperation = {
      type: "ACQUIRE",
      acquisitionId: randomUUID(),
      resource: request.resource,
      owner: request.owner,
      ttl: request.ttl,
      metadata: request.metadata,
      timestamp: Date.now(),
    };

    await this.raftService.propose(operation);
    const lock = this.getLock(request.resource);
    if (!lock || lock.acquisitionId !== operation.acquisitionId)
      throw new ConflictException("Lock acquisition lost a concurrent race");
    return { ...lock };
  }

  async releaseLock(resource: string, owner: string): Promise<void> {
    if (!this.raftService.isLeader()) {
      throw new BadRequestException(
        `Only leader can release locks. Current leader: ${this.raftService.getLeaderId()}`,
      );
    }

    const lock = this.getLock(resource);
    if (!lock) {
      throw new BadRequestException(`Lock not found: ${resource}`);
    }

    if (lock.owner !== owner) {
      throw new BadRequestException(
        `Cannot release lock owned by ${lock.owner}. Requested by ${owner}`,
      );
    }

    const operation: LockOperation = {
      type: "RELEASE",
      acquisitionId: lock.acquisitionId,
      resource,
      owner,
      timestamp: Date.now(),
    };

    await this.raftService.propose(operation);
    this.logger.log(`Lock released: ${resource} by ${owner}`, "LockService");
  }

  async renewLock(
    resource: string,
    owner: string,
    ttl?: number,
  ): Promise<Lock> {
    if (!this.raftService.isLeader()) {
      throw new BadRequestException(
        `Only leader can renew locks. Current leader: ${this.raftService.getLeaderId()}`,
      );
    }

    const lock = this.getLock(resource);
    if (!lock) {
      throw new BadRequestException(`Lock not found: ${resource}`);
    }

    if (lock.owner !== owner) {
      throw new BadRequestException(
        `Cannot renew lock owned by ${lock.owner}. Requested by ${owner}`,
      );
    }

    const operation: LockOperation = {
      type: "RENEW",
      acquisitionId: lock.acquisitionId,
      resource,
      owner,
      ttl: ttl || lock.ttl,
      timestamp: Date.now(),
    };

    await this.raftService.propose(operation);
    this.logger.log(`Lock renewed: ${resource} by ${owner}`, "LockService");

    if (this.getLock(resource) !== lock)
      throw new ConflictException("Lock has changed");
    return { ...lock };
  }

  getLock(resource: string): Lock | undefined {
    const lock = this.locks.get(resource);

    // Check if expired
    if (lock?.expiresAt && lock.expiresAt.getTime() <= Date.now()) {
      return undefined;
    }

    return lock;
  }

  getLocksByOwner(owner: string): Lock[] {
    const resources = this.locksByOwner.get(owner) || new Set();
    return Array.from(resources)
      .map((resource) => this.locks.get(resource))
      .filter(
        (lock): lock is Lock =>
          lock !== undefined &&
          (!lock.expiresAt || lock.expiresAt > new Date()),
      );
  }

  getAllLocks(): Lock[] {
    return Array.from(this.locks.values()).filter(
      (lock) => !lock.expiresAt || lock.expiresAt > new Date(),
    );
  }

  async getStats() {
    const locks = Array.from(this.locks.values());
    const now = new Date();

    const activeLocks = locks.filter(
      (lock) => !lock.expiresAt || lock.expiresAt > now,
    );

    const expiredLocks = locks.filter(
      (lock) => lock.expiresAt && lock.expiresAt <= now,
    );

    const ownerStats = new Map<string, number>();
    for (const lock of activeLocks) {
      ownerStats.set(lock.owner, (ownerStats.get(lock.owner) || 0) + 1);
    }

    return {
      nodeId: this.nodeId,
      isLeader: this.raftService.isLeader(),
      totalLocks: locks.length,
      activeLocks: activeLocks.length,
      expiredLocks: expiredLocks.length,
      locksByOwner: Object.fromEntries(ownerStats),
      oldestLock: activeLocks.reduce(
        (oldest, lock) =>
          !oldest || lock.acquiredAt < oldest.acquiredAt ? lock : oldest,
        null as Lock | null,
      ),
      mostRenewedLock: activeLocks.reduce(
        (most, lock) =>
          !most || lock.renewCount > most.renewCount ? lock : most,
        null as Lock | null,
      ),
    };
  }

  snapshot() {
    return Array.from(this.locks.values());
  }

  restore(rows: Lock[]) {
    if (!Array.isArray(rows)) throw new Error("Invalid lock snapshot");
    const locks = new Map<string, Lock>();
    const owners = new Map<string, Set<string>>();
    for (const row of rows) {
      if (
        typeof row?.resource !== "string" ||
        typeof row.owner !== "string" ||
        !Number.isFinite(Date.parse(String(row.acquiredAt))) ||
        (row.expiresAt !== undefined &&
          !Number.isFinite(Date.parse(String(row.expiresAt))))
      ) {
        throw new Error("Invalid lock entry");
      }
      locks.set(row.resource, {
        ...row,
        acquiredAt: new Date(row.acquiredAt),
        expiresAt: row.expiresAt ? new Date(row.expiresAt) : undefined,
      });
      const resources = owners.get(row.owner) ?? new Set<string>();
      resources.add(row.resource);
      owners.set(row.owner, resources);
    }
    this.locks = locks;
    this.locksByOwner = owners;
  }

  applyOperation(operation: LockOperation) {
    if (operation.type === "RELEASE" || operation.type === "RENEW") {
      const current = this.locks.get(operation.resource);
      if (
        !current ||
        current.owner !== operation.owner ||
        current.acquisitionId !== operation.acquisitionId
      )
        return;
    }
    this.metrics.incrementCounter("lock_operations_committed_total", {
      node: this.nodeId,
      type: operation.type,
    });
    switch (operation.type) {
      case "ACQUIRE":
        this.applyAcquire(operation);
        break;
      case "RELEASE":
        this.applyRelease(operation);
        break;
      case "RENEW":
        this.applyRenew(operation);
        break;
      case "EXPIRE":
        this.applyExpire(operation);
        break;
    }
  }

  private applyAcquire(operation: LockOperation) {
    const now = new Date(operation.timestamp);
    const existing = this.locks.get(operation.resource);
    if (existing) {
      if (!existing.expiresAt || existing.expiresAt > now) return;
      this.applyExpire(operation);
    }
    const lock: Lock = {
      acquisitionId: operation.acquisitionId,
      resource: operation.resource,
      owner: operation.owner!,
      acquiredAt: now,
      expiresAt: operation.ttl
        ? new Date(now.getTime() + operation.ttl * 1000)
        : undefined,
      ttl: operation.ttl,
      metadata: operation.metadata,
      renewCount: 0,
    };

    this.locks.set(operation.resource, lock);

    // Track by owner
    if (!this.locksByOwner.has(operation.owner!)) {
      this.locksByOwner.set(operation.owner!, new Set());
    }
    this.locksByOwner.get(operation.owner!)?.add(operation.resource);

    this.eventBus.emitLockEvent(
      "acquired",
      operation.resource,
      operation.owner!,
    );
    this.metrics.incrementCounter("locks_acquired_total", {
      node: this.nodeId,
    });
    this.logger.debug(
      `Lock acquired: ${operation.resource} by ${operation.owner}`,
      "LockService",
    );
  }

  private applyRelease(operation: LockOperation) {
    const lock = this.locks.get(operation.resource);
    if (!lock) return;

    this.locks.delete(operation.resource);
    this.locksByOwner.get(lock.owner)?.delete(operation.resource);

    if (this.locksByOwner.get(lock.owner)?.size === 0) {
      this.locksByOwner.delete(lock.owner);
    }

    this.eventBus.emitLockEvent("released", operation.resource, lock.owner);
    this.metrics.incrementCounter("locks_released_total", {
      node: this.nodeId,
    });
    this.logger.debug(
      `Lock released: ${operation.resource} by ${lock.owner}`,
      "LockService",
    );
  }

  private applyRenew(operation: LockOperation) {
    const lock = this.locks.get(operation.resource);
    if (!lock) return;

    if (lock.expiresAt && lock.expiresAt.getTime() <= operation.timestamp)
      return;
    lock.expiresAt = operation.ttl
      ? new Date(operation.timestamp + operation.ttl * 1000)
      : undefined;
    lock.ttl = operation.ttl;
    lock.renewCount++;

    this.eventBus.emitLockEvent("renewed", operation.resource, lock.owner);
    this.logger.debug(
      `Lock renewed: ${operation.resource} by ${lock.owner} (count: ${lock.renewCount})`,
      "LockService",
    );
  }

  private applyExpire(operation: LockOperation) {
    const lock = this.locks.get(operation.resource);
    if (!lock?.expiresAt || lock.expiresAt.getTime() > operation.timestamp)
      return;

    this.locks.delete(operation.resource);
    this.locksByOwner.get(lock.owner)?.delete(operation.resource);

    if (this.locksByOwner.get(lock.owner)?.size === 0) {
      this.locksByOwner.delete(lock.owner);
    }

    this.eventBus.emitLockEvent("expired", operation.resource, lock.owner);
    this.logger.debug(
      `Lock expired: ${operation.resource} (was owned by ${lock.owner})`,
      "LockService",
    );
  }

  private startExpirationChecker() {
    this.expirationInterval = setInterval(() => {
      if (!this.raftService.isLeader()) return;
      const timestamp = Date.now();
      for (const [resource, lock] of this.locks) {
        if (lock.expiresAt && lock.expiresAt.getTime() <= timestamp) {
          this.raftService
            .propose({ type: "EXPIRE", resource, timestamp })
            .catch((error) => this.logger.error(String(error)));
        }
      }
    }, 5000); // Check every 5 seconds
  }

  onModuleDestroy() {
    if (this.expirationInterval) {
      clearInterval(this.expirationInterval);
    }
  }
}
