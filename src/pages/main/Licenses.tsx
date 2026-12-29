import React from "react";
import { ChevronRight } from "lucide-react";
import { PageHeader } from "../../app/PageHeader";
import { Empty } from "../../components/ui/States";
import { useI18n } from "../../i18n";
import "./AboutApp.css";

/** What scripts/third-party-notices.mjs put into this build. */
async function licenseText(name: string): Promise<string> {
    const response = await fetch(`/licenses/${name}`);
    const text = await response.text();
    // A development build has none, and answers with the app's own page. The content type does not tell:
    // Tauri calls every file without an extension text/html.
    if (!response.ok || /^\s*<!doctype html/i.test(text)) throw new Error(`no licenses/${name}`);
    return text;
}

const LicenseText: React.FC<{ title: string; text: string; testId: string }> = ({ title, text, testId }) => (
    <details className="ui-card license-text" data-testid={testId}>
        <summary className="ui-row">
            <span className="ui-row-text">{title}</span>
            <ChevronRight size={16} aria-hidden="true" />
        </summary>
        <pre>{text}</pre>
    </details>
);

const Licenses: React.FC = () => {
    const { t } = useI18n();
    const [texts, setTexts] = React.useState<{ own: string; thirdParty: string } | null | undefined>(undefined);

    React.useEffect(() => {
        let left = false;
        Promise.all(["NOTICE", "LICENSE", "THIRD-PARTY.txt"].map(licenseText)).then(
            ([notice, license, thirdParty]) => left || setTexts({ own: `${notice}\n${license}`, thirdParty }),
            (err) => {
                console.warn("[Licenses] not in this build", err);
                if (!left) setTexts(null);
            }
        );
        return () => {
            left = true;
        };
    }, []);

    return (
        <div className="shell-page">
            <PageHeader title={t("settings.licenses")} back="/main/setting/about" />
            <div className="shell-page-body ui-scroll">
                {texts === null ? <Empty text={t("settings.licenses_missing")} /> : null}
                {texts ? (
                    <>
                        <LicenseText title="BuckyOSApp" text={texts.own} testId="license-own" />
                        <LicenseText title={t("settings.licenses_third_party")} text={texts.thirdParty} testId="license-third-party" />
                    </>
                ) : null}
            </div>
        </div>
    );
};

export default Licenses;
