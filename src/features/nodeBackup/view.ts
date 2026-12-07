// What node_updater answered, as the page shows it. Kept apart from the page so each answer has a test.
import type {
    BackupInfo,
    ExportResult,
    ImportResult,
    InspectResult,
    NodeBackupOp,
    NodeInfo,
    Outcome,
    Pending,
    ResetResult,
    ResultBase,
    StatusOutcome,
    Unportable,
    VerifyResult,
} from "./types";

/** Something to tell instead of going on: a text key with what it fills in, and lines to list. */
export interface Problem {
    key: string;
    params?: Record<string, string | number>;
    items?: string[];
    /** Linux: what to run in a terminal instead. */
    command?: string;
}

/** An answer that is not node_updater's result. */
export function outcomeProblem(outcome: Outcome): Problem | null {
    switch (outcome.kind) {
        case "done":
            return null;
        case "busy":
            return { key: "node_backup.problem.busy" };
        case "not_installed":
            return { key: "node_backup.problem.not_installed" };
        case "upgrade_required":
            return { key: "node_backup.problem.pre_release" };
        case "needs_sudo":
            return { key: "node_backup.problem.sudo", command: outcome.command };
        case "vanished":
            return { key: "node_backup.problem.vanished", params: { detail: outcome.detail || String(outcome.exit_code ?? "") } };
    }
}

export function unportableLines(list: readonly Unportable[] | undefined): string[] {
    return (list ?? []).map((entry) => {
        const rules = entry.rules.join(", ");
        return entry.conflict ? `${entry.path} ↔ ${entry.conflict} (${rules})` : `${entry.path} (${rules})`;
    });
}

/** Whether node_updater refused the data for this reason, by its advice or else by the reasons it gave. */
function refusedFor(result: InspectResult | ResultBase, advice: ResultBase["advice"], reason: RegExp): boolean {
    if (result.status !== "unsupported_schema") return false;
    if (result.advice) return result.advice === advice;
    const modules = "modules" in result ? result.modules ?? [] : [];
    return modules.some((check) => check.action === "unsupported" && reason.test(check.reason)) || reason.test(result.reason ?? "");
}

/** A backup made by a newer BuckyOS than this one: upgrading here is the way. */
export function tooNew(result: InspectResult | ResultBase): boolean {
    return refusedFor(result, "upgrade_buckyos", /newer/i);
}

/** Data written by a build before the first official release, which no release reads. */
export function preRelease(result: InspectResult | ResultBase): boolean {
    return refusedFor(result, "uninstall_pre_release", /pre-release/i);
}

/** Why a result is not a success; null for one that is. */
export function resultProblem(result: ResultBase): Problem | null {
    const reason = result.reason ?? "";
    switch (result.status) {
        case "success":
            return null;
        case "busy":
            return { key: "node_backup.problem.locked" };
        case "not_stopped":
            return { key: result.autostart_left_on ? "node_backup.problem.autostart_on" : "node_backup.problem.not_stopped" };
        case "source_changed":
            return { key: "node_backup.problem.source_changed" };
        case "not_activated":
            return { key: "node_backup.problem.not_activated" };
        case "unportable_names":
            return { key: "node_backup.problem.unportable", items: unportableLines(result.unportable) };
        case "not_empty":
            return { key: "node_backup.problem.not_empty", items: result.node?.residual ?? [] };
        case "unsupported_topology":
            return { key: "node_backup.problem.topology" };
        case "backup_invalid":
            return { key: "node_backup.problem.invalid", params: { reason } };
        case "owner_mismatch":
            return { key: "node_backup.problem.owner_mismatch" };
        case "environment_mismatch":
            return { key: "node_backup.problem.network", params: { reason } };
        case "unsupported_schema":
            if (tooNew(result)) return { key: "node_backup.problem.too_new" };
            if (preRelease(result)) return { key: "node_backup.problem.pre_release" };
            return { key: "node_backup.problem.unsupported", params: { module: result.module ?? "", reason } };
        case "no_space":
            return { key: "node_backup.problem.no_space", params: { reason } };
        case "io_failed":
            return { key: "node_backup.problem.io", params: { area: result.area ?? "", reason } };
        case "cancelled":
            return { key: "node_backup.problem.cancelled" };
        case "verify_failed":
            return { key: "node_backup.problem.verify_failed", params: { reason } };
        default:
            return { key: "node_backup.problem.failed", params: { status: result.status, reason } };
    }
}

export function problemOf(outcome: Outcome): Problem | null {
    return outcomeProblem(outcome) ?? (outcome.kind === "done" ? resultProblem(outcome.result) : null);
}

/** Restoring, names that do not fit are those this computer's system cannot store, and pre-release data is the backup's. */
const RESTORE_KEYS: Record<string, string> = {
    "node_backup.problem.unportable": "node_backup.problem.unportable_here",
    "node_backup.problem.pre_release": "node_backup.problem.pre_release_backup",
};

function restoreProblem(problem: Problem | null): Problem | null {
    const key = problem && RESTORE_KEYS[problem.key];
    return problem && key ? { ...problem, key } : problem;
}

/** Phases node_updater names in its progress lines; others are shown as they come. */
export const PHASES: ReadonlySet<string> = new Set([
    "lock", "stop", "validate", "scan", "copy", "checklist", "readback", "recheck", "finalize", "selfcheck", "start",
    "inspect", "clean", "convert", "migrate", "identity_backup", "delete", "seed", "wait", "request",
]);

// ---- the node and what was left unfinished ----

/** A restore or reset left unfinished: the client asks to finish it and does not offer activation. */
export function unfinished(pending: Pending | string | null | undefined): "restore" | "reset" | null {
    return pending === "restore" || pending === "reset" ? pending : null;
}

/** Which operations node_updater lets stop now: an export always, a restore while it copies. */
export function cancellable(op: NodeBackupOp | null, phase: string | undefined): boolean {
    return op === "export" || (op === "import" && phase === "copy");
}

export interface NodeView {
    /** No BuckyOS here, or nothing to tell about it. */
    node: NodeInfo | null;
    pending: Pending;
    problem: Problem | null;
}

export function statusView(status: StatusOutcome | null): NodeView {
    if (!status) return { node: null, pending: null, problem: null };
    if (status.kind === "not_installed") return { node: { state: "absent", zone_did: null, zone_host: null, owner_did: null, owner_public_key: null }, pending: null, problem: null };
    if (status.kind !== "done") return { node: null, pending: null, problem: outcomeProblem(status) };
    const { result } = status;
    const problem = result.busy ? { key: "node_backup.problem.locked" } : result.status === "success" ? null : resultProblem(result);
    return { node: result.node ?? null, pending: result.pending ?? null, problem };
}

// ---- export ----

/** Copying, reading it back and checking it again, at a pace a USB disk keeps. */
const BYTES_PER_SECOND = 40 * 1024 * 1024;
const SECONDS_PER_FILE = 0.002;

export function estimateSeconds(files: number, bytes: number): number {
    return Math.max(10, Math.ceil(bytes / BYTES_PER_SECOND + files * SECONDS_PER_FILE));
}

export type PlanView =
    | { kind: "problem"; problem: Problem }
    | { kind: "ready"; files: number; bytes: number; freeBytes: number; seconds: number; warnings: string[] };

/** `export --dry-run`: whether the export can start, and what it will take. */
export function planView(outcome: Outcome<ExportResult>, locale = "en"): PlanView {
    const problem = problemOf(outcome);
    if (problem || outcome.kind !== "done") return { kind: "problem", problem: problem ?? { key: "node_backup.problem.failed" } };
    const estimate = outcome.result.estimate;
    if (!estimate) return { kind: "problem", problem: { key: "node_backup.problem.failed", params: { status: outcome.result.status, reason: "" } } };
    if (estimate.free_bytes < estimate.bytes) {
        return {
            kind: "problem",
            problem: { key: "node_backup.problem.no_room", params: { need: formatBytes(estimate.bytes, locale), free: formatBytes(estimate.free_bytes, locale) } },
        };
    }
    return {
        kind: "ready",
        files: estimate.files,
        bytes: estimate.bytes,
        freeBytes: estimate.free_bytes,
        seconds: estimateSeconds(estimate.files, estimate.bytes),
        warnings: outcome.result.warnings ?? [],
    };
}

/** What happened to the service after an export that stopped it. */
export type ServiceAfter = "restarted" | "kept_stopped" | "not_restarted";

export type ExportView =
    | { kind: "done"; path: string; files: number; bytes: number; service: ServiceAfter; warnings: string[] }
    | { kind: "problem"; problem: Problem; service: ServiceAfter | null };

export function exportView(outcome: Outcome<ExportResult>, leaveStopped: boolean): ExportView {
    const problem = problemOf(outcome);
    const result = outcome.kind === "done" ? outcome.result : null;
    const service: ServiceAfter | null = !result ? null : leaveStopped ? "kept_stopped" : result.restarted ? "restarted" : "not_restarted";
    if (problem || !result?.backup) return { kind: "problem", problem: problem ?? { key: "node_backup.problem.failed", params: { status: result?.status ?? "", reason: "" } }, service };
    return {
        kind: "done",
        path: result.backup.path,
        files: result.backup.files,
        bytes: result.backup.bytes,
        service: service ?? "not_restarted",
        warnings: result.warnings ?? [],
    };
}

// ---- restore ----

export interface Review {
    path: string;
    backup: BackupInfo;
    /** Modules whose data this BuckyOS converts. */
    converting: string[];
    conversions: string[];
    /** Apps that cannot run here; their data is restored all the same. */
    notRunnable: { app: string; reason: string }[];
    warnings: string[];
    local: NodeInfo | null;
    /** Signed with the restore proof when this node's edition needs it. */
    deviceDoc: Record<string, unknown> | null;
    /** An empty node takes the backup; anything else is backed up and reset first. */
    route: "direct" | "wizard";
}

export type InspectView = { kind: "problem"; problem: Problem } | { kind: "choose"; candidates: string[] } | ({ kind: "ready" } & Review);

/** `inspect`: whether this backup can be restored here, and what that takes. */
export function inspectView(outcome: Outcome<InspectResult>, pending: Pending = null): InspectView {
    const early = outcomeProblem(outcome);
    if (early || outcome.kind !== "done") return { kind: "problem", problem: early ?? { key: "node_backup.problem.failed" } };
    const result = outcome.result;
    if (result.status === "backup_invalid" && (result.candidates?.length ?? 0) > 0) return { kind: "choose", candidates: result.candidates ?? [] };
    const problem = restoreProblem(resultProblem(result));
    if (problem) return { kind: "problem", problem };
    if (!result.backup || result.restorable === false) return { kind: "problem", problem: { key: "node_backup.problem.not_restorable", params: { reason: result.reason ?? "" } } };
    if (result.backup.level !== "full") return { kind: "problem", problem: { key: "node_backup.problem.identity_only" } };
    const local = result.local ?? null;
    if (local?.state === "absent") return { kind: "problem", problem: { key: "node_backup.problem.not_installed" } };
    const unfinished = pending === "restore";
    return {
        kind: "ready",
        path: result.backup.path,
        backup: result.backup,
        converting: (result.modules ?? []).filter((check) => check.action === "convert").map((check) => check.id),
        conversions: result.conversions ?? [],
        notRunnable: result.not_runnable ?? [],
        warnings: result.warnings ?? [],
        local,
        deviceDoc: result.device_doc ?? null,
        route: !local || local.state === "empty" || unfinished ? "direct" : "wizard",
    };
}

export type RestoreView = { kind: "done"; started: boolean; warnings: string[] } | { kind: "problem"; problem: Problem; rolledBack: boolean };

export function restoreView(outcome: Outcome<ImportResult>): RestoreView {
    const problem = outcomeProblem(outcome) ?? (outcome.kind === "done" ? restoreProblem(resultProblem(outcome.result)) : null);
    if (problem || outcome.kind !== "done") {
        const recovery = outcome.kind === "done" ? outcome.result.recovery : undefined;
        return { kind: "problem", problem: problem ?? { key: "node_backup.problem.failed" }, rolledBack: recovery === "rolled_back" || recovery === "unchanged" };
    }
    return { kind: "done", started: outcome.result.started === true, warnings: outcome.result.warnings ?? [] };
}

export type ResetView = { kind: "done"; identityBackup: string | null } | { kind: "problem"; problem: Problem };

export function resetView(outcome: Outcome<ResetResult>): ResetView {
    const problem = problemOf(outcome);
    if (problem || outcome.kind !== "done") return { kind: "problem", problem: problem ?? { key: "node_backup.problem.failed" } };
    return { kind: "done", identityBackup: outcome.result.identity_backup ?? null };
}

export interface CategoryView {
    name: string;
    /** Addresses requested: those already dead when the backup was made are not. */
    checked: number;
    passed: number;
    failed: { url: string; label: string; reason: string }[];
}

export type VerifyView =
    | { kind: "checked"; ok: boolean; categories: CategoryView[]; skipped: number; unavailable: string[] }
    | { kind: "problem"; problem: Problem };

/** The local pass decides whether the restore worked; the public one only reports. */
export function verifyView(outcome: Outcome<VerifyResult>): VerifyView {
    const early = outcomeProblem(outcome);
    if (early || outcome.kind !== "done") return { kind: "problem", problem: early ?? { key: "node_backup.problem.failed" } };
    const result = outcome.result;
    if (!result.categories) return { kind: "problem", problem: resultProblem(result) ?? { key: "node_backup.problem.failed", params: { status: result.status, reason: result.reason ?? "" } } };
    const entries = Object.entries(result.categories);
    const categories = entries.map(([name, { total, skipped, passed, failed }]) => ({ name, checked: total - skipped, passed, failed }));
    const skipped = entries.reduce((sum, [, category]) => sum + category.skipped, 0);
    const ok = result.status === "success" && categories.every((category) => category.failed.length === 0);
    return { kind: "checked", ok, categories, skipped, unavailable: result.unavailable_here ?? [] };
}

// ---- showing numbers ----

export function formatBytes(bytes: number, locale: string): string {
    const units = ["B", "KB", "MB", "GB", "TB"];
    let value = Number.isFinite(bytes) ? Math.max(0, bytes) : 0;
    let unit = 0;
    while (value >= 1000 && unit < units.length - 1) {
        value /= 1024;
        unit += 1;
    }
    return `${new Intl.NumberFormat(locale, { maximumFractionDigits: value >= 100 || unit === 0 ? 0 : 1 }).format(value)} ${units[unit]}`;
}

/** Seconds since the epoch, or milliseconds when that is what came. */
export function formatWhen(at: number, locale: string): string {
    const ms = at > 1e12 ? at : at * 1000;
    return new Intl.DateTimeFormat(locale, { dateStyle: "medium", timeStyle: "short" }).format(new Date(ms));
}

const SYSTEMS: Record<string, string> = { macos: "macOS", windows: "Windows", linux: "Linux" };
const CPUS: Record<string, string> = { arm64: "ARM64", aarch64: "ARM64", x86_64: "x86-64", amd64: "x86-64" };

/** `arm64-macos` as people say it. */
export function platformLabel(platform: string | null | undefined): string {
    if (!platform) return "";
    const parts = platform.toLowerCase().split("-");
    const system = parts.map((part) => SYSTEMS[part]).find(Boolean);
    const cpu = parts.map((part) => CPUS[part]).find(Boolean);
    return system ? [system, cpu].filter(Boolean).join(" · ") : platform;
}
