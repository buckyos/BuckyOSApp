import React from "react";
import { useNavigate } from "react-router-dom";
import { homeDir, join } from "@tauri-apps/api/path";
import { FolderOpen } from "lucide-react";
import { Button } from "../../components/ui/Button";
import ConfirmDialog from "../../components/ui/ConfirmDialog";
import InputDialog from "../../components/ui/InputDialog";
import { Card, Row, Section } from "../../components/ui/Rows";
import { Notice } from "../../components/ui/States";
import { CommandErrorCodes } from "../../constants/commandErrorCodes";
import { useI18n } from "../../i18n";
import { parseCommandError } from "../../utils/commandError";
import { revealMnemonic } from "../did/api";
import { useDidContext } from "../did/DidContext";
import { getIdentityDisplayName } from "../did/identityView";
import { matchAccount } from "./account";
import { chooseFolder, importBackup, inspectBackup, resetNode, verifyRestore } from "./api";
import { ExportFlow, failedCall } from "./ExportFlow";
import { InfoRow, ProblemNotice, ProgressPanel } from "./parts";
import { refreshStatus, runOperation, useNodeBackup } from "./session";
import type { LastBackup, NodeInfo, Pending } from "./types";
import {
    formatBytes,
    formatWhen,
    inspectView,
    platformLabel,
    resetView,
    restoreView,
    verifyView,
    type Problem,
    type RestoreView,
    type Review,
    type VerifyView,
} from "./view";
import { canReset, startWizard, stepMarks, wizardReducer } from "./wizard";

// ---- the backup that was picked ----

const ReviewCard: React.FC<{ review: Review }> = ({ review }) => {
    const { t, locale } = useI18n();
    const { backup, local } = review;
    const from = [platformLabel(backup.source.platform), backup.source.edition].filter(Boolean).join(" · ");
    const to = [platformLabel(local?.platform), local?.edition].filter(Boolean).join(" · ");
    return (
        <>
            <Card testId="node-backup-review">
                <InfoRow title={t("node_backup.zone")} value={backup.zone.hostname || backup.zone.did} />
                <InfoRow title={t("node_backup.owner")} value={backup.owner.did} />
                <Row title={t("node_backup.restore.exported_at")} value={formatWhen(backup.finished_at || backup.created_at, locale)} />
                {from ? <Row title={t("node_backup.restore.exported_on")} value={from} /> : null}
                {to && to !== from ? <Row title={t("node_backup.restore.restored_on")} value={to} /> : null}
                <InfoRow
                    title={t("node_backup.restore.version")}
                    value={local?.build && local.build !== backup.source.build ? `${backup.source.build} → ${local.build}` : backup.source.build}
                />
                <Row title={t("node_backup.size")} value={`${formatBytes(backup.content.bytes, locale)} · ${t("node_backup.files", { count: backup.content.files })}`} />
            </Card>
            {review.converting.length > 0 || review.conversions.length > 0 ? (
                <ProblemNotice problem={{ key: "node_backup.restore.converts", items: [...review.converting, ...review.conversions] }} tone="warn" />
            ) : null}
            {review.notRunnable.length > 0 ? (
                <ProblemNotice
                    problem={{ key: "node_backup.restore.not_runnable", items: review.notRunnable.map(({ app, reason }) => (reason ? `${app}: ${reason}` : app)) }}
                    tone="warn"
                    testId="node-backup-not-runnable"
                />
            ) : null}
            {!backup.validated ? <Notice tone="warn">{t("node_backup.restore.not_validated")}</Notice> : null}
            {review.warnings.map((warning) => (
                <Notice key={warning} tone="warn">
                    {warning}
                </Notice>
            ))}
        </>
    );
};

// ---- restoring into an empty node ----

const VerifyBlock: React.FC<{ title: string; view: VerifyView; local: boolean }> = ({ title, view, local }) => {
    const { t } = useI18n();
    if (view.kind === "problem") {
        return (
            <Section title={title}>
                <ProblemNotice problem={view.problem} tone="warn" testId={`node-backup-verify-${local ? "local" : "public"}-problem`} />
            </Section>
        );
    }
    const failed = view.categories.flatMap((category) => category.failed.map((item) => `${item.label || item.url}: ${item.reason}`));
    return (
        <Section title={title}>
            <Card testId={local ? "node-backup-verify-local" : "node-backup-verify-public"}>
                {view.categories.map((category) => (
                    <Row
                        key={category.name}
                        title={t(`node_backup.verify.category.${category.name}`)}
                        value={t("node_backup.verify.count", { passed: category.passed, total: category.checked })}
                    />
                ))}
            </Card>
            {view.skipped > 0 ? (
                <p className="node-backup-text" data-testid={`node-backup-verify-${local ? "local" : "public"}-skipped`}>
                    {t("node_backup.verify.skipped", { count: view.skipped })}
                </p>
            ) : null}
            {view.unavailable.length > 0 ? (
                <p className="node-backup-text">
                    {t("node_backup.verify.unavailable", { list: view.unavailable.map((name) => t(`node_backup.verify.category.${name}`)).join(", ") })}
                </p>
            ) : null}
            {failed.length > 0 ? (
                <ProblemNotice
                    problem={{ key: local ? "node_backup.verify.local_failed" : "node_backup.verify.public_failed", items: failed }}
                    tone={local ? "bad" : "warn"}
                    testId={`node-backup-verify-${local ? "local" : "public"}-failed`}
                />
            ) : (
                <Notice tone="ok">{t(local ? "node_backup.verify.local_ok" : "node_backup.verify.public_ok")}</Notice>
            )}
        </Section>
    );
};

type ImportStage =
    | { name: "ready" }
    | { name: "confirm" }
    | { name: "password" }
    | { name: "importing" }
    | { name: "verifying"; view: RestoreView }
    | { name: "finished"; view: RestoreView; local: VerifyView | null; publicView: VerifyView | null };

/** Confirm, unlock the identity, restore, start, then check the published addresses. */
const ImportStep: React.FC<{ review: Review; onFinished: (ok: boolean) => void }> = ({ review, onFinished }) => {
    const { t } = useI18n();
    const { activeDid } = useDidContext();
    const [stage, setStage] = React.useState<ImportStage>({ name: "ready" });
    const [password, setPassword] = React.useState("");
    const [error, setError] = React.useState("");
    const [checking, setChecking] = React.useState(false);

    const verify = async (view: RestoreView) => {
        setStage({ name: "verifying", view });
        const local = verifyView(await runOperation("verify", () => verifyRestore(review.path, "local")).catch(failedCall));
        const publicView = verifyView(await runOperation("verify", () => verifyRestore(review.path, "public")).catch(failedCall));
        setStage({ name: "finished", view, local, publicView });
    };

    const restore = async () => {
        if (!password.trim() || !activeDid) {
            setError(t("node_backup.restore.password_required"));
            return;
        }
        setError("");
        setChecking(true);
        try {
            // A wrong password is told here, before anything stops.
            await revealMnemonic(password, activeDid.id);
        } catch (failure) {
            const { code, message } = parseCommandError(failure);
            setError(code === CommandErrorCodes.InvalidPassword || message.includes("invalid_password") ? t("node_backup.restore.password_wrong") : message);
            setChecking(false);
            return;
        }
        setChecking(false);
        setStage({ name: "importing" });
        const request = {
            backup: review.path,
            backup_id: review.backup.backup_id,
            zone_did: review.backup.zone.did,
            owner_did: review.backup.owner.did,
            device_doc: review.deviceDoc,
        };
        const outcome = await runOperation("import", () => importBackup(request, password)).catch(failedCall);
        setPassword("");
        const view = restoreView(outcome);
        void refreshStatus().catch(() => undefined);
        onFinished(view.kind === "done");
        if (view.kind === "done" && view.started) await verify(view);
        else setStage({ name: "finished", view, local: null, publicView: null });
    };

    if (stage.name === "importing") return <ProgressPanel title={t("node_backup.restore.running")} note={t("node_backup.restore.running_note")} />;
    if (stage.name === "verifying") return <ProgressPanel title={t("node_backup.verify.running")} note={t("node_backup.verify.running_note")} />;

    if (stage.name === "finished") {
        const { view, local, publicView } = stage;
        if (view.kind === "problem") {
            return (
                <Section title={t("node_backup.restore.failed")}>
                    <ProblemNotice problem={view.problem} testId="node-backup-restore-problem" />
                    {view.rolledBack ? <p className="node-backup-text">{t("node_backup.restore.rolled_back")}</p> : null}
                    <div className="node-backup-actions">
                        <Button variant="primary" onClick={() => setStage({ name: "ready" })}>
                            {t("node_backup.retry")}
                        </Button>
                    </div>
                </Section>
            );
        }
        return (
            <>
                <Section title={t("node_backup.restore.done")}>
                    <Notice tone={view.started ? "ok" : "warn"}>{t(view.started ? "node_backup.restore.started" : "node_backup.restore.not_started")}</Notice>
                    {view.warnings.map((warning) => (
                        <Notice key={warning} tone="warn">
                            {warning}
                        </Notice>
                    ))}
                    <Notice tone="warn">{t("node_backup.migrate_note")}</Notice>
                </Section>
                {local ? <VerifyBlock title={t("node_backup.verify.local")} view={local} local /> : null}
                {publicView ? <VerifyBlock title={t("node_backup.verify.public")} view={publicView} local={false} /> : null}
                <div className="node-backup-actions">
                    <Button onClick={() => void verify(view)}>{t(local ? "node_backup.verify.again" : "node_backup.verify.check")}</Button>
                </div>
            </>
        );
    }

    return (
        <>
            <div className="node-backup-actions">
                <Button variant="primary" onClick={() => setStage({ name: "confirm" })} data-testid="node-backup-restore-start">
                    {t("node_backup.restore.start")}
                </Button>
            </div>
            <ConfirmDialog
                open={stage.name === "confirm"}
                title={t("node_backup.restore.confirm_title")}
                message={t("node_backup.restore.confirm_message", { zone: review.backup.zone.hostname })}
                confirmText={t("common.actions.next")}
                cancelText={t("common.actions.cancel")}
                onCancel={() => setStage({ name: "ready" })}
                onConfirm={() => setStage({ name: "password" })}
            />
            <InputDialog
                open={stage.name === "password"}
                title={t("node_backup.restore.password_title")}
                message={t("node_backup.restore.password_message", { name: getIdentityDisplayName(activeDid) || review.backup.owner.did })}
                value={password}
                onChange={setPassword}
                inputType="password"
                placeholder={t("node_backup.restore.password_placeholder")}
                confirmText={t("node_backup.restore.start")}
                cancelText={t("common.actions.cancel")}
                onConfirm={() => void restore()}
                onCancel={() => {
                    setPassword("");
                    setError("");
                    setStage({ name: "ready" });
                }}
                loading={checking}
                error={error}
            />
        </>
    );
};

// ---- resetting ----

/** Where node_updater puts the identity files of the old Zone: the user's `buckyos_backup`. */
function useIdentityBackupDir(): string | null {
    const [dir, setDir] = React.useState<string | null>(null);
    React.useEffect(() => {
        let stopped = false;
        homeDir()
            .then((home) => join(home, "buckyos_backup"))
            .then((path) => {
                if (!stopped) setDir(path);
            })
            .catch((error) => console.warn("[NodeBackup] the home folder", error));
        return () => {
            stopped = true;
        };
    }, []);
    return dir;
}

type ResetStage = { name: "ready" } | { name: "confirm" } | { name: "running" } | { name: "problem"; problem: Problem } | { name: "done"; identityBackup: string | null };

export const ResetStep: React.FC<{ allowed: boolean; onDone: (identityBackup: string | null) => void; onFailed?: () => void; intro?: string }> = ({
    allowed,
    onDone,
    onFailed,
    intro,
}) => {
    const { t } = useI18n();
    const dir = useIdentityBackupDir();
    const [stage, setStage] = React.useState<ResetStage>({ name: "ready" });

    const reset = async () => {
        setStage({ name: "running" });
        const view = resetView(await runOperation("reset", () => resetNode(dir)).catch(failedCall));
        void refreshStatus().catch(() => undefined);
        if (view.kind === "done") {
            setStage({ name: "done", identityBackup: view.identityBackup });
        } else {
            setStage({ name: "problem", problem: view.problem });
            onFailed?.();
        }
    };

    if (stage.name === "running") return <ProgressPanel title={t("node_backup.reset.running")} />;
    if (stage.name === "done") {
        return (
            <Section title={t("node_backup.reset.done")}>
                <Notice tone="ok">
                    {stage.identityBackup ? t("node_backup.reset.identity_saved", { path: stage.identityBackup }) : t("node_backup.reset.no_identity")}
                </Notice>
                <div className="node-backup-actions">
                    <Button variant="primary" onClick={() => onDone(stage.identityBackup)} data-testid="node-backup-reset-next">
                        {t("common.actions.next")}
                    </Button>
                </div>
            </Section>
        );
    }
    return (
        <>
            <div className="node-backup-card ui-card">
                <h2>{t("node_backup.reset.title")}</h2>
                {intro ? <p className="node-backup-text">{intro}</p> : null}
                <p className="node-backup-text">{t("node_backup.reset.what", { path: dir ?? "~/buckyos_backup" })}</p>
            </div>
            {stage.name === "problem" ? <ProblemNotice problem={stage.problem} testId="node-backup-reset-problem" /> : null}
            <div className="node-backup-actions">
                <Button variant="danger" disabled={!allowed || !dir} onClick={() => setStage({ name: "confirm" })} data-testid="node-backup-reset-start">
                    {t(stage.name === "problem" ? "node_backup.retry" : "node_backup.reset.start")}
                </Button>
            </div>
            <ConfirmDialog
                open={stage.name === "confirm"}
                title={t("node_backup.reset.confirm_title")}
                message={t("node_backup.reset.confirm_message", { path: dir ?? "" })}
                confirmText={t("node_backup.reset.start")}
                cancelText={t("common.actions.cancel")}
                confirmVariant="danger"
                onCancel={() => setStage({ name: "ready" })}
                onConfirm={() => void reset()}
            />
        </>
    );
};

// ---- the three steps ----

const STEP_KEYS = { backup: "node_backup.wizard.backup", reset: "node_backup.wizard.reset", restore: "node_backup.wizard.restore" } as const;

const Wizard: React.FC<{ review: Review; node: NodeInfo | null; lastBackup: LastBackup | null }> = ({ review, node, lastBackup }) => {
    const { t } = useI18n();
    const [state, dispatch] = React.useReducer(wizardReducer, true, startWizard);
    const { running } = useNodeBackup();
    return (
        <>
            <ol className="node-backup-steps" data-testid="node-backup-wizard">
                {stepMarks(state).map(({ step, mark }) => (
                    <li key={step} data-mark={mark}>
                        {t(STEP_KEYS[step])}
                        {mark === "skipped" ? ` · ${t("node_backup.wizard.skipped")}` : ""}
                    </li>
                ))}
            </ol>
            {state.step === "backup" ? (
                <>
                    <p className="node-backup-text">{t("node_backup.wizard.backup_note")}</p>
                    <ExportFlow
                        node={node}
                        lastBackup={lastBackup}
                        doneLabel={t("common.actions.next")}
                        onFinished={(ok) => (ok ? undefined : dispatch({ type: "backup_failed" }))}
                        onDone={() => dispatch({ type: "backup_done" })}
                    />
                    {running ? null : (
                        <div className="node-backup-actions">
                            <Button variant="ghost" onClick={() => dispatch({ type: "backup_skipped" })} data-testid="node-backup-skip">
                                {t("node_backup.wizard.skip")}
                            </Button>
                        </div>
                    )}
                </>
            ) : state.step === "reset" ? (
                <ResetStep
                    allowed={canReset(state)}
                    intro={t("node_backup.wizard.reset_note", { zone: review.backup.zone.hostname })}
                    onDone={(identityBackup) => dispatch({ type: "reset_done", identityBackup })}
                    onFailed={() => dispatch({ type: "reset_failed" })}
                />
            ) : (
                <>
                    <Section title={t("node_backup.wizard.restore")}>
                        <ReviewCard review={review} />
                    </Section>
                    <ImportStep review={review} onFinished={(ok) => dispatch({ type: ok ? "restore_done" : "restore_failed" })} />
                </>
            )}
        </>
    );
};

// ---- the flow ----

type Stage =
    | { name: "choose" }
    | { name: "inspecting" }
    | { name: "candidates"; candidates: string[] }
    | { name: "problem"; problem: Problem }
    | { name: "review"; review: Review; deep: boolean }
    | { name: "wizard"; review: Review };

/** §3.12 restore: pick a backup, see what it is and whose, then restore it, through the three steps when needed. */
export const RestoreFlow: React.FC<{ node: NodeInfo | null; pending: Pending; lastBackup: LastBackup | null }> = ({ node, pending, lastBackup }) => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const { activeDid, dids } = useDidContext();
    const [stage, setStage] = React.useState<Stage>({ name: "choose" });
    const [path, setPath] = React.useState<string | null>(null);

    const inspect = async (backup: string, deep = false) => {
        setPath(backup);
        setStage({ name: "inspecting" });
        const view = inspectView(await runOperation("inspect", () => inspectBackup(backup, deep)).catch(failedCall), pending);
        if (view.kind === "choose") setStage({ name: "candidates", candidates: view.candidates });
        else if (view.kind === "problem") setStage({ name: "problem", problem: view.problem });
        else setStage({ name: "review", review: view, deep });
    };

    const choose = async () => {
        const chosen = await chooseFolder(t("node_backup.restore.choose_title"), path ?? lastBackup?.dest).catch(() => null);
        if (chosen) await inspect(chosen);
    };

    if (stage.name === "wizard") return <Wizard review={stage.review} node={node} lastBackup={lastBackup} />;

    const intro = (
        <div className="node-backup-card ui-card">
            <h2>{t("node_backup.restore.title")}</h2>
            <p className="node-backup-text">{t("node_backup.restore.intro")}</p>
            {pending === "restore" ? <Notice tone="warn">{t("node_backup.pending.restore")}</Notice> : null}
            <div className="node-backup-actions">
                <Button variant={stage.name === "choose" ? "primary" : "secondary"} onClick={() => void choose()} disabled={stage.name === "inspecting"} data-testid="node-backup-pick">
                    <FolderOpen size={15} aria-hidden="true" />
                    {t(stage.name === "choose" ? "node_backup.restore.choose" : "node_backup.restore.other")}
                </Button>
            </div>
        </div>
    );

    if (stage.name === "choose") return intro;
    if (stage.name === "inspecting") {
        return (
            <>
                {intro}
                <Notice tone="busy">{t("node_backup.restore.inspecting")}</Notice>
            </>
        );
    }
    if (stage.name === "candidates") {
        return (
            <>
                {intro}
                <Section title={t("node_backup.restore.candidates")}>
                    <Card testId="node-backup-candidates">
                        {stage.candidates.map((candidate) => (
                            <Row key={candidate} title={<span className="selectable">{candidate}</span>} onClick={() => void inspect(candidate)} />
                        ))}
                    </Card>
                </Section>
            </>
        );
    }
    if (stage.name === "problem") {
        return (
            <>
                {intro}
                <ProblemNotice problem={stage.problem} testId="node-backup-inspect-problem" />
            </>
        );
    }

    const { review } = stage;
    const account = matchAccount(review.backup.owner, activeDid, dids);
    return (
        <>
            {intro}
            <Section title={t("node_backup.restore.review")}>
                <ReviewCard review={review} />
                {stage.deep ? (
                    <Notice tone="ok">{t("node_backup.restore.deep_ok")}</Notice>
                ) : (
                    <div className="node-backup-actions">
                        <Button size="sm" variant="ghost" onClick={() => path && void inspect(path, true)}>
                            {t("node_backup.restore.deep")}
                        </Button>
                    </div>
                )}
            </Section>
            {account.kind === "switch" ? (
                <>
                    <Notice tone="warn">{t("node_backup.restore.switch", { name: getIdentityDisplayName(account.identity) || review.backup.owner.did })}</Notice>
                    <div className="node-backup-actions">
                        <Button variant="primary" onClick={() => navigate("/main/setting/identities")}>
                            {t("node_backup.switch_identity")}
                        </Button>
                    </div>
                </>
            ) : account.kind === "foreign" ? (
                <Notice tone="bad">{t("node_backup.restore.foreign", { owner: account.owner })}</Notice>
            ) : review.route === "wizard" ? (
                <>
                    <Notice tone="warn">{t(review.local?.state === "activated" ? "node_backup.restore.in_use" : "node_backup.restore.residual")}</Notice>
                    <div className="node-backup-actions">
                        <Button variant="primary" onClick={() => setStage({ name: "wizard", review })} data-testid="node-backup-wizard-start">
                            {t("common.actions.next")}
                        </Button>
                    </div>
                </>
            ) : (
                <ImportStep review={review} onFinished={() => undefined} />
            )}
        </>
    );
};
