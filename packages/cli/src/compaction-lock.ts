// Host-supplied compaction transaction lock port backed by the pure
// TransactionGate from the compaction feature (explicit agentDir lock path;
// acquire/release fail closed on busy/corrupt/release errors).

import { getCompactionLockPath, TransactionGate } from "@physgo/compaction";
import type { CompactionLockPort } from "@physgo/contracts";

export function createCompactionLockPort(agentDir: string): CompactionLockPort {
	if (typeof agentDir !== "string" || agentDir.trim().length === 0) {
		throw new Error("compaction lock port agentDir is required");
	}
	const lockPath = getCompactionLockPath(agentDir);
	const gate = new TransactionGate({ lockPath });
	return {
		ownsLock: () => gate.ownsLock(),
		async acquire(context) {
			const acquired = gate.tryAcquire(context.sessionId);
			if (!acquired.ok) {
				throw new Error(
					`[compaction:LOCK_FAILED] ${String(acquired.code ?? "locked")}: ${String(acquired.message ?? "compaction lock unavailable")}`,
				);
			}
		},
		async release(_context) {
			const released = gate.release();
			if (!released.ok) {
				throw new Error(
					`[compaction:RELEASE_FAILED] ${String(released.code ?? "release-failed")}: ${String(released.message ?? "compaction lock release failed")}`,
				);
			}
		},
	};
}
