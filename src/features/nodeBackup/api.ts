import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";
import { open } from "@tauri-apps/plugin-dialog";
import type {
    ExportResult,
    ImportResult,
    InspectResult,
    Outcome,
    ProgressEvent,
    ResetResult,
    StatusOutcome,
    VerifyResult,
} from "./types";

export const PROGRESS_EVENT = "buckyos://node-backup-progress";

export function nodeStatus(): Promise<StatusOutcome> {
    return invoke<StatusOutcome>("node_backup_status");
}

export function planExport(dest: string): Promise<Outcome<ExportResult>> {
    return invoke("node_backup_plan_export", { dest });
}

export function exportNode(dest: string, leaveStopped: boolean): Promise<Outcome<ExportResult>> {
    return invoke("node_backup_export", { dest, leaveStopped });
}

export function inspectBackup(backup: string, deep = false): Promise<Outcome<InspectResult>> {
    return invoke("node_backup_inspect", { backup, deep });
}

export interface ImportRequest {
    backup: string;
    backup_id: string;
    zone_did: string;
    owner_did: string;
    device_doc: Record<string, unknown> | null;
}

export function importBackup(request: ImportRequest, password: string): Promise<Outcome<ImportResult>> {
    return invoke("node_backup_import", { request, password });
}

export function resetNode(identityBackup: string | null): Promise<Outcome<ResetResult>> {
    return invoke("node_backup_reset", { identityBackup });
}

export function verifyRestore(backup: string, via: "local" | "public"): Promise<Outcome<VerifyResult>> {
    return invoke("node_backup_verify", { backup, via });
}

export function cancelOperation(): Promise<boolean> {
    return invoke<boolean>("node_backup_cancel");
}

export function onProgress(handle: (event: ProgressEvent) => void): Promise<UnlistenFn> {
    return listen<ProgressEvent>(PROGRESS_EVENT, ({ payload }) => handle(payload));
}

/** The system's folder chooser; null when the user closed it. */
export async function chooseFolder(title: string, defaultPath?: string): Promise<string | null> {
    const chosen = await open({ directory: true, multiple: false, title, defaultPath });
    return typeof chosen === "string" ? chosen : null;
}
