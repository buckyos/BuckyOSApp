import React from "react";
import { Check, Copy } from "lucide-react";
import { Button, IconButton } from "../../components/ui/Button";
import { Card, Row } from "../../components/ui/Rows";
import { Notice, Spinner } from "../../components/ui/States";
import { useI18n } from "../../i18n";
import { cancelOperation, useNodeBackup } from "./session";
import { cancellable, formatBytes, PHASES, type Problem } from "./view";
import "./nodeBackup.css";

/** Lines of a problem are paths: a few are shown, the rest counted. */
const SHOWN_ITEMS = 20;

export const ProblemNotice: React.FC<{ problem: Problem; tone?: "warn" | "bad"; testId?: string }> = ({ problem, tone = "bad", testId }) => {
    const { t } = useI18n();
    const [copied, setCopied] = React.useState(false);
    const items = problem.items ?? [];
    return (
        <div className="node-backup-problem" data-testid={testId}>
            <Notice tone={tone}>{t(problem.key, problem.params)}</Notice>
            {items.length > 0 ? (
                <ul className="node-backup-items selectable">
                    {items.slice(0, SHOWN_ITEMS).map((item) => (
                        <li key={item}>{item}</li>
                    ))}
                    {items.length > SHOWN_ITEMS ? <li>{t("node_backup.more_items", { count: items.length - SHOWN_ITEMS })}</li> : null}
                </ul>
            ) : null}
            {problem.command ? (
                <div className="node-backup-command">
                    <code className="selectable">{problem.command}</code>
                    <IconButton
                        label={t(copied ? "ui.copied" : "ui.copy")}
                        onClick={() => void navigator.clipboard?.writeText(problem.command ?? "").then(() => setCopied(true), () => undefined)}
                    >
                        {copied ? <Check size={15} /> : <Copy size={15} />}
                    </IconButton>
                </div>
            ) : null}
        </div>
    );
};

/** The running operation: its phase, how far it is, and a way to stop it while it can be. */
export const ProgressPanel: React.FC<{ title: string; note?: string }> = ({ title, note }) => {
    const { t, locale } = useI18n();
    const { running, progress, cancelling } = useNodeBackup();
    const phase = progress?.phase;
    const filesTotal = progress?.files_total ?? 0;
    const bytesTotal = progress?.bytes_total ?? 0;
    const share = bytesTotal > 0 ? (progress?.bytes_done ?? 0) / bytesTotal : filesTotal > 0 ? (progress?.files_done ?? 0) / filesTotal : null;
    const percent = share === null ? null : Math.round(Math.min(1, Math.max(0, share)) * 100);
    return (
        <Card className="node-backup-progress" testId="node-backup-progress">
            <div className="node-backup-progress-head">
                <Spinner />
                <strong>{title}</strong>
            </div>
            <span className="node-backup-progress-phase">
                {phase ? (PHASES.has(phase) ? t(`node_backup.phase.${phase}`) : phase) : t("node_backup.phase.preparing")}
                {progress?.area ? ` · ${progress.area}` : ""}
            </span>
            {percent !== null ? (
                <div className="ui-meter" role="progressbar" aria-label={title} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                    <span style={{ width: `${percent}%`, "--ui-meter": "var(--cp-accent)" } as React.CSSProperties} />
                </div>
            ) : null}
            {filesTotal > 0 || bytesTotal > 0 ? (
                <span className="node-backup-progress-count">
                    {filesTotal > 0 ? t("node_backup.progress_files", { done: progress?.files_done ?? 0, total: filesTotal }) : ""}
                    {filesTotal > 0 && bytesTotal > 0 ? " · " : ""}
                    {bytesTotal > 0 ? `${formatBytes(progress?.bytes_done ?? 0, locale)} / ${formatBytes(bytesTotal, locale)}` : ""}
                </span>
            ) : null}
            {note ? <p className="node-backup-text">{note}</p> : null}
            {cancellable(running, phase) ? (
                <div className="node-backup-actions">
                    <Button onClick={() => void cancelOperation()} busy={cancelling} data-testid="node-backup-cancel">
                        {t(cancelling ? "node_backup.cancelling" : "common.actions.cancel")}
                    </Button>
                </div>
            ) : null}
        </Card>
    );
};

/** A label and a value that may be long: a path, a DID. */
export const InfoRow: React.FC<{ title: string; value: React.ReactNode; testId?: string }> = ({ title, value, testId }) => (
    <Row title={title} sub={<span className="selectable">{value}</span>} wrapSub testId={testId} />
);
