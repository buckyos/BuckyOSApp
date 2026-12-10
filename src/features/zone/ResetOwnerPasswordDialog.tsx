import React from "react";
import { useNavigate } from "react-router-dom";
import ConfirmDialog from "../../components/ui/ConfirmDialog";
import InputDialog from "../../components/ui/InputDialog";
import { useI18n } from "../../i18n";
import { parseCommandError } from "../../utils/commandError";
import { ForgotWalletPassword } from "../did/ForgotWalletPassword";
import { resetOwnerPassword } from "./api";
import { resetFailureOf } from "./errors";
import { zoneTitle, type ZoneView } from "./types";

/**
 * Sets the password of one of the owner's Zones to the wallet password: the wallet signs for the
 * owner key, so the old password is not needed (TODO W3).
 */
export const ResetOwnerPasswordDialog: React.FC<{ zone: ZoneView; onClose: () => void; onDone?: () => void }> = ({ zone, onClose, onDone }) => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const [password, setPassword] = React.useState("");
    const [error, setError] = React.useState("");
    const [busy, setBusy] = React.useState(false);
    const [done, setDone] = React.useState(false);
    const title = zoneTitle(zone);

    const reset = async () => {
        if (!password) {
            setError(t("zones.reset.password_required"));
            return;
        }
        setBusy(true);
        setError("");
        try {
            await resetOwnerPassword(zone.did, password);
            setPassword("");
            setDone(true);
            onDone?.();
        } catch (failure) {
            const reason = resetFailureOf(failure);
            setError(
                reason === "unreachable"
                    ? t("zones.failure.unreachable", { zone: title })
                    : t(`zones.reset.${reason}`, { message: parseCommandError(failure).message })
            );
        } finally {
            setBusy(false);
        }
    };

    if (done) {
        return (
            <ConfirmDialog
                open
                title={t("zones.reset.done_title")}
                message={t("zones.reset.done_text", { zone: title })}
                confirmText={t("common.actions.done")}
                showCancel={false}
                onConfirm={onClose}
                onCancel={onClose}
            />
        );
    }
    return (
        <InputDialog
            open
            title={t("zones.reset.title", { zone: title })}
            message={t("zones.reset.text")}
            value={password}
            onChange={(value) => {
                setPassword(value);
                setError("");
            }}
            inputType="password"
            placeholder={t("sign.password")}
            confirmText={t("zones.reset.submit")}
            cancelText={t("common.actions.cancel")}
            onConfirm={() => void reset()}
            onCancel={onClose}
            loading={busy}
            error={error}
            testId="reset-owner-password"
        >
            <ForgotWalletPassword
                onImport={() => {
                    onClose();
                    navigate("/import");
                }}
            />
        </InputDialog>
    );
};
