import { describe, expect, it } from "vitest";
import en from "../../i18n/translations/en";
import type { BackupInfo, ExportResult, InspectResult, NodeInfo, Outcome, StatusOutcome, VerifyResult } from "./types";
import {
    cancellable,
    exportView,
    PHASES,
    inspectView,
    planView,
    platformLabel,
    resetView,
    restoreView,
    statusView,
    unfinished,
    verifyView,
    type Problem,
} from "./view";

const done = <R extends { status: string }>(result: R): Outcome<R> => ({ kind: "done", exit_code: result.status === "success" ? 0 : 1, result });

const backup: BackupInfo = {
    path: "/media/disk/BuckyOS-Backup-alice-20261130-120000",
    backup_id: "b1",
    level: "full",
    created_at: 1_790_000_000,
    finished_at: 1_790_000_600,
    owner: { did: "did:bns:alice", public_key: { kty: "OKP", crv: "Ed25519", x: "x" } },
    zone: { did: "did:web:alice.example.com", hostname: "alice.example.com" },
    source: { build: "0.7.0+build261130", platform: "arm64-macos", edition: "full" },
    validated: true,
    content: { files: 120, bytes: 3_000_000 },
};

const node = (state: NodeInfo["state"]): NodeInfo => ({
    state,
    zone_did: state === "activated" ? "did:web:other.example.com" : null,
    zone_host: null,
    owner_did: null,
    owner_public_key: null,
    platform: "x86_64-windows",
    edition: "lite",
    build: "0.7.0+build261201",
});

const inspected = (extra: Partial<InspectResult>): Outcome<InspectResult> =>
    done({ status: "success", backup, modules: [], conversions: [], not_runnable: [], local: node("empty"), restorable: true, ...extra });

/** A text key each problem names has to be there. */
function text(problem: Problem): string {
    const value = problem.key.split(".").reduce<unknown>((at, part) => (at as Record<string, unknown> | undefined)?.[part], en);
    expect(typeof value, problem.key).toBe("string");
    return value as string;
}

describe("what inspect says about a backup", () => {
    it("restores straight into an empty node", () => {
        const view = inspectView(inspected({ modules: [{ id: "msg-center", source: "12", local: "13", action: "convert", reason: "" }], conversions: ["session paths"] }));
        expect(view).toMatchObject({ kind: "ready", route: "direct", converting: ["msg-center"], conversions: ["session paths"] });
    });

    it("goes through the three steps when the node is in use or holds old data", () => {
        expect(inspectView(inspected({ local: node("activated") }))).toMatchObject({ kind: "ready", route: "wizard" });
        expect(inspectView(inspected({ local: node("residual") }))).toMatchObject({ kind: "ready", route: "wizard" });
    });

    it("restores straight away over a restore that did not finish", () => {
        expect(inspectView(inspected({ local: node("residual") }), "restore")).toMatchObject({ kind: "ready", route: "direct" });
    });

    it("lists the apps that cannot run here but restores them", () => {
        const view = inspectView(inspected({ not_runnable: [{ app: "jarvis", reason: "needs containers" }] }));
        expect(view).toMatchObject({ kind: "ready", notRunnable: [{ app: "jarvis", reason: "needs containers" }] });
        // Another edition: the device document goes to the import to be signed with the proof.
        expect(inspectView(inspected({ device_doc: { name: "ood1", support_container: false } }))).toMatchObject({
            kind: "ready",
            deviceDoc: { name: "ood1", support_container: false },
        });
        expect(inspectView(inspected({}))).toMatchObject({ kind: "ready", deviceDoc: null });
    });

    it("offers the backups a folder holds", () => {
        const candidates = ["/media/disk/BuckyOS-Backup-a", "/media/disk/BuckyOS-Backup-b"];
        expect(inspectView(done({ status: "backup_invalid", reason: "no backup.json", candidates }))).toEqual({ kind: "choose", candidates });
    });

    it("tells why a backup cannot be restored", () => {
        const cases: [Outcome<InspectResult>, string][] = [
            [done({ status: "backup_invalid", reason: "index digest differs", candidates: [] }), "node_backup.problem.invalid"],
            [
                done({ status: "unsupported_schema", module: "msg-center", reason: "schema 14 is newer than 13", modules: [{ id: "msg-center", source: "14", local: "13", action: "unsupported", reason: "newer" }] }),
                "node_backup.problem.too_new",
            ],
            [done({ status: "unsupported_schema", module: "msg-center", reason: "schema 3 is too old" }), "node_backup.problem.unsupported"],
            [
                done({
                    status: "unsupported_schema",
                    module: "msg-center",
                    reason: "the backup was made by a pre-release build of BuckyOS; the official release cannot restore it",
                    modules: [{ id: "msg-center", source: "12", local: "13", action: "unsupported", reason: "the backup was made by a pre-release build of BuckyOS; the official release cannot restore it" }],
                }),
                "node_backup.problem.pre_release_backup",
            ],
            [done({ status: "owner_mismatch" }), "node_backup.problem.owner_mismatch"],
            [done({ status: "environment_mismatch", reason: "bns_host differs" }), "node_backup.problem.network"],
            [inspected({ backup: { ...backup, level: "identity" } }), "node_backup.problem.identity_only"],
            [inspected({ restorable: false, reason: "no room" }), "node_backup.problem.not_restorable"],
            [{ kind: "upgrade_required", detail: "unrecognized subcommand" }, "node_backup.problem.pre_release"],
            [{ kind: "not_installed", root: "C:\\buckyos" }, "node_backup.problem.not_installed"],
            [{ kind: "busy", op: "export" }, "node_backup.problem.busy"],
            [{ kind: "vanished", exit_code: null, detail: "killed" }, "node_backup.problem.vanished"],
        ];
        for (const [outcome, key] of cases) {
            const view = inspectView(outcome);
            expect(view.kind, key).toBe("problem");
            if (view.kind === "problem") {
                expect(view.problem.key).toBe(key);
                text(view.problem);
            }
        }
    });

    it("names the files this system cannot store", () => {
        const view = inspectView(
            done({
                status: "unportable_names",
                unportable: [
                    { path: "data/home/alice/a:b", rules: ["R2"], conflict: null },
                    { path: "data/home/alice/Readme", rules: ["R7"], conflict: "data/home/alice/README" },
                ],
            })
        );
        expect(view).toEqual({
            kind: "problem",
            problem: {
                key: "node_backup.problem.unportable_here",
                items: ["data/home/alice/a:b (R2)", "data/home/alice/Readme ↔ data/home/alice/README (R7)"],
            },
        });
    });

    it("gives the sudo command to run on Linux", () => {
        const view = inspectView({ kind: "needs_sudo", command: "sudo /opt/buckyos/bin/node-updater/node_updater inspect" });
        expect(view).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.sudo", command: "sudo /opt/buckyos/bin/node-updater/node_updater inspect" } });
    });
});

describe("the export", () => {
    const estimate = { files: 10, bytes: 2_000_000_000, free_bytes: 50_000_000_000, max_file_bytes: 1_000_000, filesystem: "exfat" };

    it("estimates before anything stops", () => {
        const view = planView(done<ExportResult>({ status: "success", estimate, warnings: ["a socket was skipped"] }));
        expect(view).toMatchObject({ kind: "ready", files: 10, bytes: 2_000_000_000, freeBytes: 50_000_000_000, warnings: ["a socket was skipped"] });
        expect(view.kind === "ready" && view.seconds).toBeGreaterThan(10);
    });

    it("stops at names, room and other failures", () => {
        const names = planView(done<ExportResult>({ status: "unportable_names", unportable: [{ path: "data/home/alice/x?", rules: ["R2"], conflict: null }] }));
        expect(names).toEqual({ kind: "problem", problem: { key: "node_backup.problem.unportable", items: ["data/home/alice/x? (R2)"] } });
        const room = planView(done<ExportResult>({ status: "success", estimate: { ...estimate, free_bytes: 500 } }), "en");
        expect(room).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.no_room", params: { need: "1.9 GB", free: "500 B" } } });
        expect(planView(done<ExportResult>({ status: "no_space", reason: "FAT32 cannot hold 5 GB" }))).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.no_space" } });
        expect(planView(done<ExportResult>({ status: "not_activated" }))).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.not_activated" } });
    });

    it("says where the backup is and what became of BuckyOS", () => {
        const result: ExportResult = { status: "success", backup: { path: "/media/disk/BuckyOS-Backup-x", backup_id: "b1", files: 10, bytes: 99 }, restarted: true };
        expect(exportView(done(result), false)).toMatchObject({ kind: "done", path: "/media/disk/BuckyOS-Backup-x", service: "restarted" });
        expect(exportView(done({ ...result, restarted: false }), true)).toMatchObject({ kind: "done", service: "kept_stopped" });
        expect(exportView(done({ ...result, restarted: false }), false)).toMatchObject({ kind: "done", service: "not_restarted" });
    });

    it("tells a failed export apart, whatever it left in the folder", () => {
        const view = exportView(done<ExportResult>({ status: "source_changed", restarted: true }), false);
        expect(view).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.source_changed" }, service: "restarted" });
        expect(exportView(done<ExportResult>({ status: "cancelled", restarted: true }), false)).toMatchObject({ problem: { key: "node_backup.problem.cancelled" } });
        expect(exportView({ kind: "vanished", exit_code: 137, detail: "" }, false)).toMatchObject({ kind: "problem", service: null });
    });

    it("tells data a release cannot read by node_updater's advice, or else by its reason", () => {
        const refused = (extra: Partial<ExportResult>) => planView(done<ExportResult>({ status: "unsupported_schema", recovery: "unchanged", ...extra }));
        const preRelease = refused({ area: "etc/start_config.json", reason: "start configuration at its pre-release location" });
        expect(preRelease).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.pre_release" } });
        if (preRelease.kind === "problem") expect(text(preRelease.problem)).toContain("Uninstall BuckyOS completely");
        expect(refused({ advice: "uninstall_pre_release", reason: "schema 3" })).toMatchObject({ problem: { key: "node_backup.problem.pre_release" } });
        expect(refused({ advice: "upgrade_buckyos", reason: "schema 99" })).toMatchObject({ problem: { key: "node_backup.problem.too_new" } });
        expect(refused({ advice: "upgrade_buckyos", reason: "written by a pre-release build" })).toMatchObject({ problem: { key: "node_backup.problem.too_new" } });
    });

    it("tells an automatic start that cannot be turned off from a service still running", () => {
        const left = exportView(done<ExportResult>({ status: "not_stopped", autostart_left_on: "schtasks exit=Some(1)", restarted: false }), true);
        expect(left).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.autostart_on" } });
        if (left.kind === "problem") text(left.problem);
        expect(exportView(done<ExportResult>({ status: "not_stopped", restarted: false }), false)).toMatchObject({ problem: { key: "node_backup.problem.not_stopped" } });
    });
});

describe("the restore and the reset", () => {
    it("starts or explains", () => {
        expect(restoreView(done({ status: "success", started: true, warnings: ["host account not restored"] }))).toEqual({
            kind: "done",
            started: true,
            warnings: ["host account not restored"],
        });
        expect(restoreView(done({ status: "success", started: false }))).toMatchObject({ kind: "done", started: false });
        expect(restoreView(done({ status: "not_empty", recovery: "unchanged", node: { ...node("residual"), residual: ["data/home/bob"] } }))).toEqual({
            kind: "problem",
            problem: { key: "node_backup.problem.not_empty", items: ["data/home/bob"] },
            rolledBack: true,
        });
        expect(restoreView(done({ status: "migration_failed", recovery: "incomplete", reason: "x" }))).toMatchObject({ kind: "problem", rolledBack: false });
        expect(restoreView(done({ status: "unsupported_schema", recovery: "unchanged", reason: "the backup was made by a pre-release build of BuckyOS" }))).toMatchObject({
            kind: "problem",
            problem: { key: "node_backup.problem.pre_release_backup" },
            rolledBack: true,
        });
        expect(restoreView({ kind: "upgrade_required", detail: "" })).toMatchObject({ problem: { key: "node_backup.problem.pre_release" } });
    });

    it("says where the identity files went", () => {
        expect(resetView(done({ status: "success", identity_backup: "/home/a/buckyos_backup/BuckyOS-Identity-x" }))).toEqual({
            kind: "done",
            identityBackup: "/home/a/buckyos_backup/BuckyOS-Identity-x",
        });
        expect(resetView(done({ status: "success", identity_backup: null }))).toEqual({ kind: "done", identityBackup: null });
        expect(resetView(done({ status: "io_failed", area: "security/", reason: "denied" }))).toMatchObject({ kind: "problem", problem: { key: "node_backup.problem.io" } });
    });

    it("lets only a copying restore or any export be stopped", () => {
        expect(cancellable("export", "readback")).toBe(true);
        expect(cancellable("import", "copy")).toBe(true);
        expect(cancellable("import", "migrate")).toBe(false);
        expect(cancellable("reset", "delete")).toBe(false);
        expect(cancellable(null, undefined)).toBe(false);
    });
});

describe("the published addresses after a restore", () => {
    const category = (total: number, failed: number) => ({
        total,
        passed: total - failed,
        skipped: 0,
        failed: Array.from({ length: failed }, (_, index) => ({ url: `https://share.alice.example.com/s/${index}`, label: "", reason: "404" })),
    });

    it("passes when every address answers", () => {
        const view = verifyView(done<VerifyResult>({ status: "success", via: "local", categories: { share: category(3, 0), public: category(2, 0) }, unavailable_here: ["aiws"] }));
        expect(view).toMatchObject({ kind: "checked", ok: true, unavailable: ["aiws"] });
    });

    it("fails on one that does not", () => {
        const view = verifyView(done<VerifyResult>({ status: "verify_failed", via: "local", categories: { share: category(3, 1) } }));
        expect(view).toMatchObject({ kind: "checked", ok: false });
        expect(view.kind === "checked" && view.categories[0]).toMatchObject({ name: "share", passed: 2, failed: [{ reason: "404" }] });
    });

    it("leaves addresses already dead at backup time out of the count", () => {
        const view = verifyView(
            done<VerifyResult>({ status: "success", via: "local", categories: { share: { total: 4, passed: 3, skipped: 1, failed: [] }, public: category(2, 0) } }),
        );
        expect(view).toMatchObject({ kind: "checked", ok: true, skipped: 1 });
        expect(view.kind === "checked" && view.categories[0]).toMatchObject({ name: "share", checked: 3, passed: 3 });
    });

    it("tells when it could not check at all", () => {
        expect(verifyView(done<VerifyResult>({ status: "verify_failed", reason: "services did not come up" }))).toMatchObject({
            kind: "problem",
            problem: { key: "node_backup.problem.verify_failed" },
        });
    });
});

describe("the node and what was left unfinished", () => {
    const status = (result: StatusOutcome) => result;

    it("reads the owner and an unfinished restore", () => {
        const view = statusView(status({ kind: "done", exit_code: 0, result: { status: "success", node: node("residual"), pending: "restore", busy: false }, last_backup: null }));
        expect(view).toMatchObject({ node: { state: "residual" }, pending: "restore", problem: null });
        expect(unfinished(view.pending)).toBe("restore");
        expect(unfinished("reset")).toBe("reset");
        expect(unfinished("migrate")).toBeNull();
        expect(unfinished(null)).toBeNull();
    });

    it("shows a computer without BuckyOS as such", () => {
        expect(statusView(status({ kind: "not_installed", root: "/opt/buckyos", last_backup: null }))).toMatchObject({ node: { state: "absent" }, problem: null });
    });

    it("says when another node_updater holds the lock", () => {
        const view = statusView(status({ kind: "done", exit_code: 0, result: { status: "success", node: node("activated"), pending: null, busy: true }, last_backup: null }));
        expect(view.problem?.key).toBe("node_backup.problem.locked");
    });

    it("tells that a BuckyOS without these commands is a pre-release build", () => {
        expect(statusView(status({ kind: "upgrade_required", detail: "", last_backup: null })).problem?.key).toBe("node_backup.problem.pre_release");
    });
});

describe("words", () => {
    it("has a text for every name that comes from node_updater", () => {
        const names = [
            ...[...PHASES, "preparing"].map((phase) => `phase.${phase}`),
            ...["status", "plan_export", "export", "inspect", "import", "reset", "verify"].map((op) => `running.${op}`),
            ...["absent", "empty", "activated", "residual"].map((state) => `state.${state}`),
            ...["restore", "reset", "migrate"].map((pending) => `pending.${pending}`),
            ...["restarted", "kept_stopped", "not_restarted"].map((service) => `export.service_${service}`),
            ...["share", "public", "ndn", "homestation", "aiws"].map((category) => `verify.category.${category}`),
        ];
        for (const name of names) text({ key: `node_backup.${name}` });
    });

    it("names systems as people do", () => {
        expect(platformLabel("arm64-macos")).toBe("macOS · ARM64");
        expect(platformLabel("x86_64-windows")).toBe("Windows · x86-64");
        expect(platformLabel("something-else")).toBe("something-else");
        expect(platformLabel(null)).toBe("");
    });
});
