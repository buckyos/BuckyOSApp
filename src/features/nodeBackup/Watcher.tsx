import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import ConfirmDialog from "../../components/ui/ConfirmDialog";
import { useI18n } from "../../i18n";
import { refreshStatus } from "./session";
import { statusView, unfinished } from "./view";

export const NODE_BACKUP_PATH = "/main/setting/node-backup";

let asked = false;

/** Desktop, once per start: reads the local BuckyOS's status and asks to finish what was left unfinished. */
export const NodeBackupWatcher: React.FC = () => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const location = useLocation();
    const [left, setLeft] = React.useState<"restore" | "reset" | null>(null);
    const onPage = location.pathname.startsWith(NODE_BACKUP_PATH);
    const onPageNow = React.useRef(onPage);
    onPageNow.current = onPage;

    React.useEffect(() => {
        let stopped = false;
        refreshStatus()
            .then((status) => {
                const pending = unfinished(statusView(status).pending);
                if (!stopped && pending && !asked) {
                    asked = true;
                    // Already where it is finished: nothing to ask.
                    if (!onPageNow.current) setLeft(pending);
                }
            })
            .catch((error) => console.warn("[NodeBackup] status at start", error));
        return () => {
            stopped = true;
        };
    }, []);

    React.useEffect(() => {
        if (onPage) setLeft(null);
    }, [onPage]);
    return (
        <ConfirmDialog
            open={left !== null && !onPage}
            title={t(left === "reset" ? "node_backup.pending.reset_title" : "node_backup.pending.restore_title")}
            message={t(left === "reset" ? "node_backup.pending.reset" : "node_backup.pending.restore")}
            confirmText={t("node_backup.pending.go")}
            cancelText={t("node_backup.pending.later")}
            onCancel={() => setLeft(null)}
            onConfirm={() => {
                const open = left ?? undefined;
                setLeft(null);
                navigate(NODE_BACKUP_PATH, { state: { open } });
            }}
        />
    );
};
