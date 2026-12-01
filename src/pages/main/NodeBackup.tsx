import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Archive, Eraser, RotateCcw } from "lucide-react";
import { PageHeader } from "../../app/PageHeader";
import { Card, Row, Section } from "../../components/ui/Rows";
import { Notice, Spinner } from "../../components/ui/States";
import { ExportFlow } from "../../features/nodeBackup/ExportFlow";
import { InfoRow, ProblemNotice, ProgressPanel } from "../../features/nodeBackup/parts";
import { ResetStep, RestoreFlow } from "../../features/nodeBackup/RestoreFlow";
import { refreshStatus, useNodeBackup } from "../../features/nodeBackup/session";
import { formatWhen, statusView } from "../../features/nodeBackup/view";
import { useI18n } from "../../i18n";

const icon = { size: 17, strokeWidth: 1.8, "aria-hidden": true } as const;

export type NodeBackupView = "overview" | "export" | "restore" | "reset";

/** Where another page sends the user: a flow to open, or what was left unfinished. Each flow is a
 * history entry of the page, so Back leaves it; `inner` when the page itself opened it. */
export interface NodeBackupEntry {
    open?: Exclude<NodeBackupView, "overview">;
    inner?: boolean;
}

/** Backup and restore of the BuckyOS on this computer (§3.12); not the identity's backup. */
const NodeBackup: React.FC = () => {
    const { t, locale } = useI18n();
    const location = useLocation();
    const navigate = useNavigate();
    const entry = (location.state ?? {}) as NodeBackupEntry;
    const view: NodeBackupView = entry.open ?? "overview";
    const { status, running } = useNodeBackup();
    const { node, pending, problem } = statusView(status);
    const lastBackup = status?.last_backup ?? null;

    React.useEffect(() => {
        void refreshStatus().catch((error) => console.warn("[NodeBackup] status", error));
    }, []);

    const open = (next: Exclude<NodeBackupView, "overview">) => navigate(location.pathname, { state: { open: next, inner: true } satisfies NodeBackupEntry });
    const overview = () => (entry.inner ? navigate(-1) : navigate(location.pathname, { replace: true, state: null }));

    return (
        <div className="shell-page">
            {/* Nothing leaves the page while an operation runs: its result is shown here. */}
            <PageHeader title={t("node_backup.title")} back={running ? false : view === "overview" ? "/main/setting" : true} />
            <div className="shell-page-body ui-scroll" data-testid="node-backup-page">
                {view !== "overview" && status === null ? (
                    <Notice tone="busy">{t("node_backup.running.status")}</Notice>
                ) : view === "export" ? (
                    <ExportFlow node={node} lastBackup={lastBackup} onDone={overview} onClose={overview} />
                ) : view === "restore" ? (
                    <RestoreFlow node={node} pending={pending} lastBackup={lastBackup} />
                ) : view === "reset" ? (
                    <ResetStep allowed intro={t("node_backup.pending.reset")} onDone={() => navigate(location.pathname, { replace: true, state: { open: "restore", inner: entry.inner } satisfies NodeBackupEntry })} />
                ) : running ? (
                    <ProgressPanel title={t(`node_backup.running.${running}`)} />
                ) : (
                    <>
                        {problem ? <ProblemNotice problem={problem} tone="warn" testId="node-backup-status-problem" /> : null}
                        {pending ? <Notice tone="warn">{t(`node_backup.pending.${pending}`)}</Notice> : null}
                        <Section title={t("node_backup.node_title")}>
                            <Card testId="node-backup-node">
                                {status === null ? (
                                    <Row title={t("node_backup.state_label")} end={<Spinner />} />
                                ) : (
                                    <Row title={t("node_backup.state_label")} value={node ? t(`node_backup.state.${node.state}`) : "–"} />
                                )}
                                {node?.state === "activated" ? (
                                    <>
                                        <InfoRow title={t("node_backup.zone")} value={node.zone_host ?? node.zone_did ?? ""} />
                                        <InfoRow title={t("node_backup.owner")} value={node.owner_did ?? ""} />
                                    </>
                                ) : null}
                                {lastBackup ? (
                                    <Row
                                        title={t("node_backup.last_backup")}
                                        sub={<span className="selectable">{lastBackup.path}</span>}
                                        wrapSub
                                        value={formatWhen(lastBackup.at, locale)}
                                    />
                                ) : (
                                    <Row title={t("node_backup.last_backup")} value={t("node_backup.never")} />
                                )}
                            </Card>
                        </Section>
                        <Section note={t("node_backup.identity_note")}>
                            <Card>
                                <Row
                                    icon={<Archive {...icon} />}
                                    title={t("node_backup.export.entry")}
                                    sub={t("node_backup.export.entry_sub")}
                                    onClick={() => open("export")}
                                    disabled={node?.state !== "activated"}
                                    testId="node-backup-export"
                                />
                                <Row
                                    icon={<RotateCcw {...icon} />}
                                    title={t("node_backup.restore.entry")}
                                    sub={t("node_backup.restore.entry_sub")}
                                    onClick={() => open("restore")}
                                    disabled={!node || node.state === "absent"}
                                    testId="node-backup-restore"
                                />
                                {pending === "reset" ? (
                                    <Row icon={<Eraser {...icon} />} title={t("node_backup.reset.resume")} onClick={() => open("reset")} testId="node-backup-reset" />
                                ) : null}
                            </Card>
                        </Section>
                    </>
                )}
            </div>
        </div>
    );
};

export default NodeBackup;
