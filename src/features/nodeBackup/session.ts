// What the client knows about the local BuckyOS between pages: the last status, and the operation
// running now with its progress. The Rust side runs one operation at a time; this follows it.
import React from "react";
import * as api from "./api";
import type { NodeBackupOp, Progress, StatusOutcome } from "./types";

export interface NodeBackupSnapshot {
    status: StatusOutcome | null;
    running: NodeBackupOp | null;
    progress: Progress | null;
    cancelling: boolean;
}

let snapshot: NodeBackupSnapshot = { status: null, running: null, progress: null, cancelling: false };
const listeners = new Set<() => void>();

function patch(next: Partial<NodeBackupSnapshot>) {
    snapshot = { ...snapshot, ...next };
    listeners.forEach((listener) => listener());
}

function subscribe(listener: () => void) {
    listeners.add(listener);
    return () => {
        listeners.delete(listener);
    };
}

export function getNodeBackup(): NodeBackupSnapshot {
    return snapshot;
}

export function useNodeBackup(): NodeBackupSnapshot {
    return React.useSyncExternalStore(subscribe, getNodeBackup);
}

let listening: Promise<unknown> | null = null;

function followProgress() {
    listening ??= api
        .onProgress(({ op, progress }) => {
            if (snapshot.running === op) patch({ progress });
        })
        .catch((error) => {
            listening = null;
            console.warn("[NodeBackup] progress events", error);
        });
}

/**
 * Runs one operation; meanwhile the page shows its progress and quitting asks first. A status read
 * this page started is let finish first: the Rust side would answer the operation with `busy`.
 */
export async function runOperation<T>(op: NodeBackupOp, run: () => Promise<T>): Promise<T> {
    followProgress();
    while (statusCall) await statusCall.catch(() => undefined);
    patch({ running: op, progress: null, cancelling: false });
    try {
        return await run();
    } finally {
        patch({ running: null, progress: null, cancelling: false });
    }
}

export async function cancelOperation(): Promise<void> {
    patch({ cancelling: true });
    if (!(await api.cancelOperation().catch(() => false))) patch({ cancelling: false });
}

/** Operations that stop or change the local BuckyOS. */
export function maintains(op: NodeBackupOp | null): boolean {
    return op === "export" || op === "import" || op === "reset";
}

let statusCall: Promise<StatusOutcome> | null = null;

/** Reads the status again; a call already on its way is shared. A busy answer keeps what was known. */
export function refreshStatus(): Promise<StatusOutcome> {
    statusCall ??= api
        .nodeStatus()
        .then((status) => {
            if (status.kind !== "busy" || !snapshot.status) patch({ status });
            return status;
        })
        .finally(() => {
            statusCall = null;
        });
    return statusCall;
}
