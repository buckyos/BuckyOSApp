import React from "react";
import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import { ChevronRight, ListX } from "lucide-react";
import { Avatar, toneOf } from "../components/ui/Avatar";
import { useI18n } from "../i18n";
import { clearRecentAlerts, recentAlerts } from "../features/notify/api";
import type { Alert } from "../features/notify/types";
import { avatarDisplayUrl } from "../features/did/ownerDocument";
import { useZoneImage } from "../features/zone/images";
import { rowTime } from "../features/activity/view";

function open(alert: Alert | null) {
    void invoke("tray_popover_open", { alert }).catch((error) => console.error("[Tray] opening failed", error));
}

/** Public avatars load in the webview. Zone paths use the client's own connection. */
function publicAvatar(reference: string | null | undefined, zoneHost: string | undefined): string | null {
    if (!reference) return null;
    const avatar = reference.trim();
    const generated = avatarDisplayUrl(avatar);
    if (generated) return generated;
    try {
        const url = new URL(avatar, zoneHost ? `https://${zoneHost}/` : undefined);
        if (url.protocol !== "https:" || url.username || url.password) return null;
        const zone = zoneHost?.toLowerCase();
        if (zone && (url.hostname === zone || url.hostname.endsWith(`.${zone}`))) return null;
        return url.href;
    } catch {
        return null;
    }
}

const AlertRow: React.FC<{ alert: Alert; time: string }> = ({ alert, time }) => {
    const publicImage = publicAvatar(alert.avatar, alert.zoneHost);
    const zoneImage = useZoneImage(alert.zone, alert.zoneHost, publicImage ? null : alert.avatar);
    const sender = alert.target.kind === "message" ? alert.target.entity_id ?? alert.target.session_id : alert.title;
    return (
        <button type="button" className="tray-row" onClick={() => open(alert)}>
            <Avatar src={publicImage ?? zoneImage} name={alert.title} id={sender} size={34} />
            <span className="tray-text">
                <span className="tray-row-head">
                    <span className="tray-title">{alert.title}</span>
                    <span className="tray-time">{time}</span>
                </span>
                {alert.body && <span className="tray-body">{alert.body}</span>}
            </span>
        </button>
    );
};

/** The native snapshot is newest first. Keep that order for both the Zones and their rows. */
function groupByZone(alerts: Alert[]) {
    const groups = new Map<string, Alert[]>();
    for (const alert of alerts) {
        const rows = groups.get(alert.zone);
        if (rows) rows.push(alert);
        else groups.set(alert.zone, [alert]);
    }
    return groups;
}

const TrayPopover: React.FC = () => {
    const { t, locale } = useI18n();
    const [alerts, setAlerts] = React.useState<Alert[]>([]);
    const [clearing, setClearing] = React.useState(false);
    const [errorKey, setErrorKey] = React.useState("");

    React.useEffect(() => {
        let stopped = false;
        let newer = false;
        const changed = listen<Alert[]>("tray://alerts", ({ payload }) => {
            newer = true;
            if (!stopped) setAlerts(payload);
        });
        void changed
            .then(() => recentAlerts())
            .then((recent) => {
                if (!stopped && !newer) setAlerts(recent);
            })
            .catch((error) => {
                console.warn("[Tray] could not read notifications", error);
                if (!stopped && !newer) setErrorKey("activity.failed");
            });
        return () => {
            stopped = true;
            void changed.then((stop) => stop()).catch(() => undefined);
        };
    }, []);

    // Where the popover takes the focus (macOS), Esc closes it, as it would a menu.
    React.useEffect(() => {
        const escape = (event: KeyboardEvent) => {
            if (event.key === "Escape") void invoke("tray_popover_close").catch(() => undefined);
        };
        window.addEventListener("keydown", escape);
        return () => window.removeEventListener("keydown", escape);
    }, []);

    const clear = async () => {
        setClearing(true);
        setErrorKey("");
        try {
            await clearRecentAlerts();
        } catch (error) {
            console.warn("[Tray] could not clear notifications", error);
            setErrorKey("activity.change_failed");
        } finally {
            setClearing(false);
        }
    };

    const hover = (inside: boolean) => void invoke("tray_popover_hover", { inside }).catch(() => undefined);
    const now = Date.now();
    return (
        <div className="tray-popover" data-testid="tray-popover" onPointerEnter={() => hover(true)} onPointerLeave={() => hover(false)}>
            <header className="tray-head">
                <h1>{t("tray.popover_title")} {alerts.length > 0 && <span className="tray-count">{alerts.length}</span>}</h1>
                <button type="button" className="tray-clear" onClick={clear} disabled={clearing || !alerts.length}>
                    <ListX size={15} aria-hidden="true" /> {t("tray.popover_clear")}
                </button>
            </header>
            <div className="tray-groups">
                {errorKey && <p className="tray-error" role="alert">{t(errorKey)}</p>}
                {Array.from(groupByZone(alerts), ([zone, rows]) => {
                    const { zoneLabel, zoneHost } = rows[0];
                    const name = zoneLabel || zoneHost || zone;
                    return (
                        <section key={zone}>
                            <h2 className="tray-zone" style={{ "--tray-zone-color": toneOf(zone) } as React.CSSProperties} title={zoneHost || zone}>
                                <span className="tray-zone-label">{t("zones.one")}</span>
                                <span className="tray-zone-name">{name}</span>
                                {zoneHost && zoneHost !== name && <span className="tray-zone-host">{zoneHost}</span>}
                            </h2>
                            {rows.map((alert) => <AlertRow key={alert.tag} alert={alert} time={rowTime(alert.atMs, now, locale)} />)}
                        </section>
                    );
                })}
            </div>
            <button type="button" className="tray-all" onClick={() => open(null)}>
                {t("tray.popover_all")} <ChevronRight size={15} aria-hidden="true" />
            </button>
        </div>
    );
};

export default TrayPopover;
