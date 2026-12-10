import React from "react";
import { Button } from "../../components/ui/Button";
import { useI18n } from "../../i18n";
import "./forgotPassword.css";

/**
 * Under a wallet password: what to do when it is forgotten. The password exists only on this
 * device; the recovery phrase imports the identity again with a new one (TODO W2). Without
 * `onImport` (a window of its own, which cannot go there) it says where the import is.
 */
export const ForgotWalletPassword: React.FC<{ onImport?: () => void }> = ({ onImport }) => {
    const { t } = useI18n();
    const [open, setOpen] = React.useState(false);
    const helpId = React.useId();
    return (
        <div className="forgot-password">
            <button
                type="button"
                className="ui-link"
                aria-expanded={open}
                aria-controls={helpId}
                onClick={() => setOpen((value) => !value)}
                data-testid="wallet-forgot-password"
            >
                {t("wallet_forgot.link")}
            </button>
            {open ? (
                <div id={helpId} className="forgot-password-help" data-testid="wallet-forgot-password-help">
                    <p>{t("wallet_forgot.help")}</p>
                    {onImport ? (
                        <Button size="sm" onClick={onImport} data-testid="wallet-forgot-password-import">
                            {t("wallet_forgot.import")}
                        </Button>
                    ) : (
                        <p>{t("wallet_forgot.where")}</p>
                    )}
                </div>
            ) : null}
        </div>
    );
};
