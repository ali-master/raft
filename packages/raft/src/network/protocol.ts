import { RaftValidationException } from "../exceptions";
import type { RaftReply } from "../types";

export function negotiate(
  local: readonly number[] = [1],
  offered: readonly number[] = [1],
) {
  if (
    !Array.isArray(offered) ||
    offered.length > 16 ||
    offered.some((v) => !Number.isSafeInteger(v) || v < 1)
  )
    throw new RaftValidationException("Invalid protocol offer");
  if (local.includes(2) && offered.includes(2)) return 2;
  if (local.includes(1) && offered.includes(1)) return 1;
  throw new RaftValidationException("No common protocol version");
}

export function checkReply(
  local: readonly number[] | undefined,
  rpcId: string | undefined,
  reply: RaftReply,
) {
  const selected =
    reply?.protocolVersion === undefined ? 1 : reply.protocolVersion;
  if (
    !reply ||
    negotiate(local, [selected]) !== selected ||
    (selected === 2 && (!rpcId || reply.rpcId !== rpcId))
  )
    throw new RaftValidationException("Invalid protocol reply");
}
