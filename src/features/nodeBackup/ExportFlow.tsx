import React from "react";
import { useNavigate } from "react-router-dom";
import { FolderOpen } from "lucide-react";
import { Button } from "../../components/ui/Button";
import { Switch } from "../../components/ui/Field";
import { Card, Row, Section } from "../../components/ui/Rows";
import { Notice, Spinner } from "../../components/ui/States";
import { useI18n } from "../../i18n";
import { parseCommandError } from "../../utils/commandError";
import { useDidContext } from "../did/DidContext";
import { getIdentityDisplayName } from "../did/identityView";
import { matchAccount } from "./account";
import { chooseFolder, exportNode, planExport } from "./api";
import { InfoRow, ProblemNotice, ProgressPanel } from "./parts";
import { refreshStatus, runOperation } from "./session";
import type { LastBackup, NodeInfo, Outcome } from "./types";
import { exportView, formatBytes, planView, type ExportView, type PlanView } from "./view";

type Stage = { name: "choose" } | { name: "planning" } | { name: "planned"; plan: PlanView } | { name: "running" } | { name: "finished"; view: ExportView };

/** A command the client could not even send comes back as an operation that vanished. */
export function failedCall(error: unknown): Outcome<never> {
    return { kind: "vanished", exit_code: null, detail: parseCommandError(error).message };
}

export function durationText(seconds: number, t: (key: string, params?: Record<string, string | number>) => string): string {
    if (seconds < 60) return t("node_backup.export.time_less_minute");
    const minutes = Math.ceil(seconds / 60);
    return minutes > 90 ? t("node_backup.export.time_hours", { hours: Math.round(minutes / 6) / 10 }) : t("node_backup.export.time_minutes", { minutes });
}

interface ExportFlowProps {
    node: NodeInfo | null;
    lastBackup: LastBackup | null;
    /** An export ended; true when there is a backup. */
    onFinished?: (ok: boolean) => void;
    /** The user has seen the backup that was made. */
    onDone: () => void;
    /** Leaving after a failed export; without it only trying again is offered. */
    onClose?: () => void;
    /** What the last button of a successful export says. */
    doneLabel?: string;
}

/** §3.12 export: the owner only; what it means; a folder, then a dry run before anything stops. */
export const ExportFlow: React.FC<ExportFlowProps> = ({ node, lastBackup, onFinished, onDone, onClose, doneLabel }) => {
    const { t, locale } = useI18n();
    const navigate = useNavigate();
    const { activeDid, dids } = useDidContext();
    const [dest, setDest] = React.useState<string | null>(null);
    const [leaveStopped, setLeaveStopped] = React.useState(false);
    const [stage, setStage] = React.useState<Stage>({ name: "choose" });

    if (!node || node.state !== "activated") {
        return <Notice tone="warn">{t("node_backup.export.not_activated")}</Notice>;
    }
    const account = matchAccount({ did: node.owner_did, public_key: node.owner_public_key }, activeDid, dids);
    if (account.kind !== "match") {
        return (
            <div className="node-backup-card ui-card" data-testid="node-backup-export-owner">
                {account.kind === "switch" ? (
                    <>
                        <Notice tone="warn">{t("node_backup.export.switch", { name: getIdentityDisplayName(account.identity) || node.owner_did || "" })}</Notice>
                        <div className="node-backup-actions">
                            <Button variant="primary" onClick={() => navigate("/main/setting/identities")}>
                                {t("node_backup.switch_identity")}
                            </Button>
                        </div>
                    </>
                ) : (
                    <Notice tone="bad">{t("node_backup.export.foreign", { owner: account.owner })}</Notice>
                )}
            </div>
        );
    }

    const plan = async (folder: string) => {
        setStage({ name: "planning" });
        const outcome = await runOperation("plan_export", () => planExport(folder)).catch(failedCall);
        setStage({ name: "planned", plan: planView(outcome, locale) });
    };

    const choose = async () => {
        const chosen = await chooseFolder(t("node_backup.export.choose_title"), dest ?? lastBackup?.dest).catch((error) => {
            console.warn("[NodeBackup] choosing a folder failed", error);
            return null;
        });
        if (!chosen) return;
        setDest(chosen);
        await plan(chosen);
    };

    const start = async () => {
        if (!dest) return;
        setStage({ name: "running" });
        const outcome = await runOperation("export", () => exportNode(dest, leaveStopped)).catch(failedCall);
        const view = exportView(outcome, leaveStopped);
        setStage({ name: "finished", view });
        onFinished?.(view.kind === "done");
        void refreshStatus().catch(() => undefined);
    };

    if (stage.name === "running") return <ProgressPanel title={t("node_backup.export.running")} note={t("node_backup.export.running_note")} />;

    if (stage.name === "finished") {
        const { view } = stage;
        const service = view.service ? t(`node_backup.export.service_${view.service}`) : null;
        return view.kind === "done" ? (
            <Section title={t("node_backup.export.done")}>
                <Card testId="node-backup-export-done">
                    <InfoRow title={t("node_backup.location")} value={view.path} />
                    <Row title={t("node_backup.size")} value={`${formatBytes(view.bytes, locale)} · ${t("node_backup.files", { count: view.files })}`} />
                </Card>
                {service ? <p className="node-backup-text">{service}</p> : null}
                {view.service === "kept_stopped" ? <Notice tone="warn">{t("node_backup.migrate_note")}</Notice> : null}
                {view.warnings.map((warning) => (
                    <Notice key={warning} tone="warn">
                        {warning}
                    </Notice>
                ))}
                <div className="node-backup-actions">
                    <Button variant="primary" onClick={onDone}>
                        {doneLabel ?? t("common.actions.done")}
                    </Button>
                </div>
            </Section>
        ) : (
            <Section title={t("node_backup.export.failed")}>
                <ProblemNotice problem={view.problem} testId="node-backup-export-problem" />
                <p className="node-backup-text">{t("node_backup.export.again")}</p>
                {view.service === "restarted" || view.service === "kept_stopped" ? <p className="node-backup-text">{service}</p> : null}
                <div className="node-backup-actions">
                    <Button variant="primary" onClick={() => (dest ? void plan(dest) : setStage({ name: "choose" }))}>
                        {t("node_backup.retry")}
                    </Button>
                    {onClose ? <Button onClick={onClose}>{t("common.back")}</Button> : null}
                </div>
            </Section>
        );
    }

    const ready = stage.name === "planned" && stage.plan.kind === "ready" ? stage.plan : null;
    return (
        <>
            <div className="node-backup-card ui-card">
                <h2>{t("node_backup.export.title")}</h2>
                <p className="node-backup-text">{t("node_backup.export.stop_note")}</p>
                <p className="node-backup-text">{t("node_backup.export.plain_note")}</p>
            </div>
            <Section title={t("node_backup.export.where")}>
                <Card>
                    <Row
                        icon={<FolderOpen size={17} strokeWidth={1.8} aria-hidden="true" />}
                        title={dest ? <span className="selectable">{dest}</span> : t("node_backup.export.no_folder")}
                        end={
                            <Button size="sm" onClick={() => void choose()} disabled={stage.name === "planning"} data-testid="node-backup-choose">
                                {t("node_backup.choose")}
                            </Button>
                        }
                    />
                    <Row
                        title={t("node_backup.export.leave_stopped")}
                        sub={t("node_backup.export.leave_stopped_sub")}
                        wrapSub
                        end={<Switch label={t("node_backup.export.leave_stopped")} checked={leaveStopped} onChange={setLeaveStopped} testId="node-backup-leave-stopped" />}
                    />
                </Card>
            </Section>
            {stage.name === "planning" ? (
                <Notice tone="busy">{t("node_backup.export.planning")}</Notice>
            ) : stage.name === "planned" && stage.plan.kind === "problem" ? (
                <ProblemNotice problem={stage.plan.problem} testId="node-backup-plan-problem" />
            ) : ready ? (
                <Card testId="node-backup-plan">
                    <Row title={t("node_backup.size")} value={`${formatBytes(ready.bytes, locale)} · ${t("node_backup.files", { count: ready.files })}`} />
                    <Row title={t("node_backup.export.free")} value={formatBytes(ready.freeBytes, locale)} />
                    <Row title={t("node_backup.export.time")} value={durationText(ready.seconds, t)} />
                </Card>
            ) : null}
            {ready?.warnings.map((warning) => (
                <Notice key={warning} tone="warn">
                    {warning}
                </Notice>
            ))}
            <div className="node-backup-actions">
                <Button variant="primary" disabled={!ready} onClick={() => void start()} data-testid="node-backup-export-start">
                    {stage.name === "planning" ? <Spinner /> : null}
                    {t("node_backup.export.start")}
                </Button>
            </div>
        </>
    );
};
