import React from "react";
import { useNavigate } from "react-router-dom";
import { ChevronDown, ExternalLink, File, FolderDown, Link, MapPin, Text } from "lucide-react";
import { PLACE_SCHEMA, type ShareLink } from "buckyos/content";
import { PHONE_PATHS } from "../../app/phone/paths";
import { Button } from "../../components/ui/Button";
import { Notice, Spinner } from "../../components/ui/States";
import { Sheet } from "../../components/ui/Sheet";
import { useI18n } from "../../i18n";
import { AppIcon } from "../apps/AppTile";
import { appName } from "../apps/catalog";
import { clientRuntime } from "../content/clientRuntime";
import { failureText } from "../content/openFailure";
import { readLink } from "../content/openUrl";
import { useDidContext } from "../did/DidContext";
import { formatBytes } from "../nodeBackup/view";
import { SessionNotice } from "../zone/SessionNotice";
import { zoneTitle, type ZoneView } from "../zone/types";
import { useZones } from "../zone/ZoneContext";
import { ZoneMark } from "../zone/ZoneMark";
import { bytesOf, filesOf } from "./content";
import type { Share, ShareFailure } from "./shareDesk";
import { shownTargets, type ShareTarget } from "./targets";
import { useShareTargets } from "./useShareTargets";
import "../container/container.css";
import "./share.css";

const SYSTEM_LABELS = new Set(["share-message", "share-post", "share-save", "share-aiws"]);

/** The links another app shared that belong to one of the user's own Zones. */
function ownLink(share: Share, zones: ZoneView[]): string | null {
    const link = share.items.find((item): item is ShareLink => item.kind === "link");
    if (!link || share.items.length > 1) return null;
    const { kind } = readLink(link.url, zones);
    return kind === "unsupported" || kind === "unknown-zone" ? null : link.url;
}

/** Where what another app shared goes. It is asked each time. */
export const SharePanel: React.FC<{ share: Share }> = ({ share }) => {
    const { t } = useI18n();
    const { zones, current, loading } = useZones();
    const { activeDid, dids, loading: loadingDids } = useDidContext();
    const [chosen, setChosen] = React.useState<string | null>(null);
    const zone = zones.find((candidate) => candidate.did === chosen) ?? current ?? zones[0] ?? null;
    const navigate = useNavigate();
    const desk = clientRuntime.share;

    const ready = Boolean(activeDid) && zones.length > 0;
    React.useEffect(() => {
        if (share.aside && ready) desk.setAside(false);
    }, [share.aside, ready, desk]);

    const open = !share.aside;
    const go = (path: string) => {
        desk.setAside(true);
        clientRuntime.minimize();
        navigate(path);
    };
    const link = ownLink(share, zones);

    const body = () => {
        if (share.state === "reading") {
            return (
                <div className="share-waiting" role="status" data-testid="share-reading">
                    <Spinner />
                    {t("share.reading")}
                </div>
            );
        }
        if (share.state === "refused") {
            return (
                <>
                    <Notice tone="bad" testId="share-refused">{t(`share.refused.${share.refusal}`)}</Notice>
                    <div className="share-actions">
                        <Button onClick={() => desk.dismiss()}>{t("ui.close")}</Button>
                    </div>
                </>
            );
        }
        if (share.save) return <SaveProgress share={share} zones={zones} />;
        if (loading || loadingDids) return <div className="share-waiting"><Spinner /></div>;
        if (!activeDid) {
            return (
                <Notice
                    tone="idle"
                    testId="share-no-account"
                    action={<Button size="sm" variant="primary" onClick={() => go(dids.length > 0 ? "/main/setting/identities" : "/")}>{t("common.actions.next")}</Button>}
                >
                    {t("share.no_account")}
                </Notice>
            );
        }
        if (!zone) {
            return (
                <Notice
                    tone="idle"
                    testId="share-no-zone"
                    action={<Button size="sm" variant="primary" onClick={() => go(PHONE_PATHS.home)}>{t("common.actions.next")}</Button>}
                >
                    {t("share.no_zone")}
                </Notice>
            );
        }
        return (
            <>
                {link ? (
                    <div className="create-list">
                        <button type="button" className="create-item" data-testid="share-open-link" onClick={() => void clientRuntime.openShared(link)}>
                            <ExternalLink size={20} strokeWidth={1.8} aria-hidden="true" />
                            <span className="ui-row-title">{t("share.open")}</span>
                        </button>
                    </div>
                ) : null}
                <SessionNotice zone={zone} />
                {share.failure ? <Failure failure={share.failure} zones={zones} /> : null}
                <Targets key={zone.did} share={share} zone={zone} />
            </>
        );
    };

    return (
        <Sheet open={open} title={t("share.title")} onClose={() => desk.dismiss()} testId="share-panel">
            {share.state === "ready" ? <Content share={share} /> : null}
            {share.state === "ready" && !share.save && activeDid && zones.length > 1 ? (
                <div className="share-zones" role="radiogroup" aria-label={t("zones.title")}>
                    {zones.map((candidate) => (
                        <button
                            key={candidate.did}
                            type="button"
                            role="radio"
                            className="share-zone"
                            aria-checked={candidate.did === zone?.did}
                            disabled={Boolean(share.giving)}
                            data-zone={candidate.host}
                            onClick={() => setChosen(candidate.did)}
                        >
                            <ZoneMark zone={candidate} size={24} />
                            <span>{zoneTitle(candidate)}</span>
                        </button>
                    ))}
                </div>
            ) : null}
            <div className="share-body">{body()}</div>
        </Sheet>
    );
};

const Failure: React.FC<{ failure: ShareFailure; zones: ZoneView[] }> = ({ failure, zones }) => {
    const { t, contentLocale } = useI18n();
    const zone = zones.find((candidate) => candidate.did === failure.zone);
    const entry = zone && clientRuntime.open.cachedCatalog(zone)?.entries.find((candidate) => candidate.id === failure.app);
    return (
        <Notice tone="bad" testId="share-failure">
            {failureText(t, failure, { zone: zone ? zoneTitle(zone) : "", app: entry ? appName(entry, contentLocale) : failure.app ?? "" })}
        </Notice>
    );
};

/** What is being shared, so that the user sees it before it goes anywhere. */
const Content: React.FC<{ share: Share }> = ({ share }) => {
    const { t, locale } = useI18n();
    const files = filesOf(share.items);
    const said = share.items.find((item) => item.kind !== "file");
    const from = share.origin ? t("share.from", { app: share.origin }) : "";
    const line = (parts: string[]) => {
        const text = parts.filter(Boolean).join(" · ");
        return text ? <span className="ui-row-sub">{text}</span> : null;
    };
    if (files.length > 0) {
        return (
            <div className="share-content" data-testid="share-content">
                {share.thumbnail ? <img className="share-picture" src={share.thumbnail} alt="" /> : <File size={24} strokeWidth={1.7} aria-hidden="true" />}
                <span className="ui-row-text">
                    <span className="ui-row-title">{files.length === 1 ? files[0].name : t("share.files", { count: files.length })}</span>
                    {line([formatBytes(bytesOf(files), locale), from])}
                    {said ? line([said.kind === "link" ? said.title ?? said.url : said.text]) : null}
                </span>
            </div>
        );
    }
    if (said?.kind === "link") {
        const place = said.data?.schema === PLACE_SCHEMA ? (said.data.value as { name?: string; address?: string }) : null;
        const host = new URL(said.url).host;
        const Icon = place ? MapPin : Link;
        return (
            <div className="share-content" data-testid="share-content">
                <Icon size={24} strokeWidth={1.7} aria-hidden="true" />
                <span className="ui-row-text">
                    <span className="ui-row-title">{place?.name ?? said.title ?? said.url}</span>
                    {place?.address ? line([place.address]) : null}
                    {line([host, from])}
                </span>
            </div>
        );
    }
    return (
        <div className="share-content" data-testid="share-content">
            <Text size={24} strokeWidth={1.7} aria-hidden="true" />
            <span className="ui-row-text">
                <span className="share-text">{said?.text}</span>
                {line([from])}
            </span>
        </div>
    );
};

const Targets: React.FC<{ share: Share; zone: ZoneView }> = ({ share, zone }) => {
    const { t, contentLocale } = useI18n();
    const { targets, loading, failed, workspaces, reload } = useShareTargets(zone, share.items);
    const [all, setAll] = React.useState(false);
    if (zone.session.state !== "signed_in") return null;
    if (loading) {
        return (
            <div className="share-waiting" role="status">
                <Spinner />
                {t("share.looking")}
            </div>
        );
    }
    const shown = all ? targets : shownTargets(targets);
    const again = <Button size="sm" onClick={reload}>{t("ui.retry")}</Button>;

    const label = (target: ShareTarget) => {
        const { app } = target;
        if (app?.share) return `${app.share.title} · ${target.title}`;
        if (SYSTEM_LABELS.has(target.handlerId) && target.key === `system#${target.handlerId}`) return t(`share.to.${target.handlerId}`);
        return app ? appName(app, contentLocale) : target.handlerId;
    };

    return (
        <>
            {failed ? <Notice tone="bad" action={again}>{t("open.failure.unreachable", { zone: zone.name ?? zone.host })}</Notice> : null}
            {shown.length > 0 ? (
                <div className="create-list" data-testid="share-targets">
                    {shown.map((target) => (
                        <button
                            key={target.key}
                            type="button"
                            className="create-item"
                            data-target={target.key}
                            data-dim={share.giving && share.giving !== target.key ? true : undefined}
                            disabled={Boolean(share.giving)}
                            onClick={() => void clientRuntime.share.give(zone.did, target)}
                        >
                            {target.app ? <AppIcon zone={zone} entry={target.app} size={36} /> : <FolderDown size={24} strokeWidth={1.8} aria-hidden="true" />}
                            <span className="ui-row-text">
                                <span className="ui-row-title">{label(target)}</span>
                                {target.apart ? <span className="ui-row-sub">{target.apart}</span> : null}
                            </span>
                            {share.giving === target.key ? <Spinner /> : null}
                        </button>
                    ))}
                    {shown.length < targets.length ? (
                        <button type="button" className="create-item" data-testid="share-more" onClick={() => setAll(true)}>
                            <ChevronDown size={20} strokeWidth={1.8} aria-hidden="true" />
                            <span className="ui-row-title">{t("share.more", { count: targets.length - shown.length })}</span>
                        </button>
                    ) : null}
                </div>
            ) : null}
            {workspaces === "loading" && !failed ? (
                <div className="share-waiting" role="status">
                    <Spinner />
                    {t("share.workspaces_loading")}
                </div>
            ) : null}
            {workspaces === "failed" && !failed ? <Notice tone="warn" action={again}>{t("share.workspaces_failed")}</Notice> : null}
            {targets.length === 0 && !failed && workspaces !== "loading" ? (
                <Notice tone="idle" testId="share-none">{t("share.none", { zone: zoneTitle(zone) })}</Notice>
            ) : null}
        </>
    );
};

/** Keeping the files in the user's Files in the Zone, which the client does itself. */
const SaveProgress: React.FC<{ share: Share; zones: ZoneView[] }> = ({ share, zones }) => {
    const { t, locale } = useI18n();
    const desk = clientRuntime.share;
    const save = share.save!;
    const zone = zones.find((candidate) => candidate.did === save.zone);
    const names = { zone: zone ? zoneTitle(zone) : "", app: "" };
    if (save.state === "done") {
        return (
            <>
                <Notice tone="ok" testId="share-saved">{savedText(t, share, names.zone)}</Notice>
                <div className="share-actions">
                    <Button
                        onClick={() => {
                            desk.finish(false);
                            void clientRuntime.openSaved(share);
                        }}
                        data-testid="share-saved-open"
                    >
                        {t("share.open")}
                    </Button>
                    <Button variant="primary" onClick={() => desk.finish(true)} data-testid="share-saved-done">{t("common.actions.done")}</Button>
                </div>
            </>
        );
    }
    if (save.state === "failed") {
        return (
            <>
                {zone ? <SessionNotice zone={zone} /> : null}
                <Notice tone="bad" testId="share-save-failed">{t("share.save_failed")} {save.failure ? failureText(t, save.failure, names) : ""}</Notice>
                <div className="share-actions">
                    <Button onClick={() => desk.giveUpSaving()}>{t("common.actions.cancel")}</Button>
                    <Button variant="primary" onClick={() => void desk.save(save.zone)} data-testid="share-save-retry">{t("ui.retry")}</Button>
                </div>
            </>
        );
    }
    const percent = save.total > 0 ? Math.round((save.done / save.total) * 100) : 0;
    const label = t("share.saving", { zone: names.zone });
    return (
        <>
            <span className="ui-row-title" role="status">{label}</span>
            <div className="ui-meter" role="progressbar" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={percent}>
                <span style={{ width: `${percent}%`, "--ui-meter": "var(--cp-accent)" } as React.CSSProperties} />
            </div>
            <span className="ui-row-sub">{formatBytes(save.done, locale)} / {formatBytes(save.total, locale)}</span>
            <div className="share-actions">
                <Button onClick={() => desk.stopSaving()} data-testid="share-save-cancel">{t("common.actions.cancel")}</Button>
            </div>
        </>
    );
};

/** Where a share was saved. A name that was taken got a number. */
export function savedText(t: (key: string, params?: Record<string, string | number>) => string, share: Share, zone: string): string {
    const paths = share.save?.paths ?? [];
    const name = paths[0]?.slice(paths[0].lastIndexOf("/") + 1) ?? "";
    return paths.length === 1 ? t("share.saved_one", { name, zone }) : t("share.saved_many", { count: paths.length, zone });
}
