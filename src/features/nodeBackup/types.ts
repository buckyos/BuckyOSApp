// Backup, restore and reset of the BuckyOS on this computer: what node_backup (Rust) answers and
// what node_updater writes into its result (notepads/buckyos-app-backup-restore-todo.md §3.4 in the
// buckyos repository).

export type NodeBackupOp = "status" | "plan_export" | "export" | "inspect" | "import" | "reset" | "verify";

export interface PublicKeyJwk {
    kty?: string;
    crv?: string;
    x?: string;
    [key: string]: unknown;
}

export type NodeState = "absent" | "empty" | "activated" | "residual";

/** The local node as node_updater sees it. */
export interface NodeInfo {
    state: NodeState;
    zone_did: string | null;
    zone_host: string | null;
    owner_did: string | null;
    owner_public_key: PublicKeyJwk | null;
    device_name?: string | null;
    edition?: string | null;
    platform?: string | null;
    build?: string | null;
    running?: boolean;
    residual?: string[];
    free_bytes?: number;
}

export type Pending = "restore" | "reset" | "migrate" | null;

export interface Unportable {
    path: string;
    rules: string[];
    conflict: string | null;
}

/** Fields every result has; `status` is `success` or why not. */
export interface ResultBase {
    status: string;
    phase?: string;
    recovery?: string;
    module?: string;
    area?: string;
    reason?: string;
    source_build?: string | null;
    target_build?: string;
    node?: NodeInfo;
    unportable?: Unportable[];
    warnings?: string[];
    /** With `not_stopped`: why the host's automatic start stayed on. */
    autostart_left_on?: string;
    /** With `unsupported_schema`: what the user should do about data this BuckyOS cannot read. */
    advice?: "uninstall_pre_release" | "upgrade_buckyos";
}

export interface StatusResult extends ResultBase {
    pending?: Pending;
    busy?: boolean;
}

export interface ExportEstimate {
    files: number;
    bytes: number;
    free_bytes: number;
    max_file_bytes?: number;
    filesystem?: string;
}

export interface ExportResult extends ResultBase {
    estimate?: ExportEstimate;
    backup?: { path: string; backup_id: string; files: number; bytes: number };
    restarted?: boolean;
}

export interface BackupInfo {
    path: string;
    backup_id: string;
    level: string;
    created_at: number;
    finished_at: number;
    owner: { did: string; public_key: PublicKeyJwk | null };
    zone: { did: string; hostname: string };
    device?: { name: string; did: string };
    exported_by?: string | null;
    source: { build: string; platform: string; edition: string; root?: string };
    validated: boolean;
    content: { files: number; bytes: number };
    checklist?: Record<string, number>;
}

export interface ModuleCheck {
    id: string;
    source: string;
    local: string;
    action: "same" | "convert" | "unsupported" | string;
    reason: string;
}

export interface InspectResult extends ResultBase {
    backup?: BackupInfo;
    candidates?: string[];
    modules?: ModuleCheck[];
    conversions?: string[];
    not_runnable?: { app: string; reason: string }[];
    local?: NodeInfo;
    restorable?: boolean;
    /** The device document the owner signs again for this node's edition, or null. */
    device_doc?: Record<string, unknown> | null;
}

export interface ImportResult extends ResultBase {
    started?: boolean;
}

export interface ResetResult extends ResultBase {
    identity_backup?: string | null;
    started?: boolean;
}

export interface VerifyCategory {
    total: number;
    passed: number;
    skipped: number;
    failed: { url: string; label: string; reason: string }[];
}

export interface VerifyResult extends ResultBase {
    via?: "local" | "public";
    categories?: Record<string, VerifyCategory>;
    unavailable_here?: string[];
}

export type Outcome<R extends ResultBase = ResultBase> =
    | { kind: "done"; exit_code: number | null; result: R }
    | { kind: "busy"; op: NodeBackupOp }
    | { kind: "not_installed"; root: string }
    | { kind: "upgrade_required"; detail: string }
    | { kind: "needs_sudo"; command: string }
    | { kind: "vanished"; exit_code: number | null; detail: string };

export interface LastBackup {
    dest: string;
    path: string;
    /** Seconds since the epoch. */
    at: number;
}

export type StatusOutcome = Outcome<StatusResult> & { last_backup: LastBackup | null };

/** One line node_updater printed while it worked. */
export interface Progress {
    phase?: string;
    area?: string;
    files_done?: number;
    files_total?: number;
    bytes_done?: number;
    bytes_total?: number;
}

export interface ProgressEvent {
    op: NodeBackupOp;
    progress: Progress;
}
