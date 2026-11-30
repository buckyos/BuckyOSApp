// The phone's system drawer, slid out from the left by the avatar of any title row (buckyos
// product/desktop/StatusBar.md "侧边栏"): who is signed in and the Zone (switching it), Home, the open
// apps, Settings and system information. It replaces the app switcher of the old header and Home.
import React from "react";
import { useNavigate } from "react-router-dom";
import { House, Info, Settings, X } from "lucide-react";
import { IconButton } from "../../components/ui/Button";
import { Avatar } from "../../components/ui/Avatar";
import { useI18n } from "../../i18n";
import { appName, findApp } from "../apps/catalog";
import { AppIcon } from "../apps/AppTile";
import { clientRuntime } from "../content/clientRuntime";
import { tabOfView } from "../content/phoneTabs";
import { useOverlay } from "../content/useOverlay";
import { useRuntime } from "../content/useRuntime";
import { AccountArea } from "../zone/AccountArea";
import { useZones } from "../zone/ZoneContext";
import { openApps } from "./openApps";
import { systemDrawer, useSystemDrawer } from "./drawer";
import "./container.css";

export const SystemDrawer: React.FC = () => {
    const { t, contentLocale } = useI18n();
    const navigate = useNavigate();
    const open = useSystemDrawer();
    const { current } = useZones();
    const { views, front } = useRuntime();
    const close = () => systemDrawer.close();
    useOverlay(open, close);
    React.useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key === "Escape") close();
        };
        window.addEventListener("keydown", onKey);
        return () => window.removeEventListener("keydown", onKey);
    }, [open]);

    const go = (path: string) => {
        close();
        clientRuntime.minimize();
        navigate(path);
    };
    const catalog = current ? clientRuntime.open.cachedCatalog(current) : undefined;
    // A tab's view can be gone to, not closed: it is one of the tabs.
    const apps = current ? openApps(views, current.did) : [];

    return (
        <div className="sys-drawer" data-open={open || undefined} aria-hidden={!open} inert={!open} data-testid="system-drawer">
            <button type="button" className="sys-drawer-scrim" aria-label={t("ui.close")} onClick={close} tabIndex={-1} />
            <aside className="sys-drawer-panel" aria-label={t("container.drawer")}>
                <div className="sys-drawer-account">{open ? <AccountArea /> : null}</div>
                <nav className="sys-drawer-nav">
                    <button type="button" className="sys-drawer-item" onClick={() => go("/main/home")} data-testid="drawer-home">
                        <House size={20} aria-hidden="true" />
                        <span>{t("container.home")}</span>
                    </button>
                </nav>
                <div className="sys-drawer-section">{t("container.open_apps")}</div>
                <div className="sys-drawer-apps ui-scroll" data-testid="drawer-apps">
                    {apps.length > 0 ? (
                        apps.map((view) => {
                            const entry = catalog && findApp(catalog, view.appInstance);
                            const name = entry ? appName(entry, contentLocale) : view.app;
                            return (
                                <div key={view.id} className="sys-drawer-app" data-front={view.id === front || undefined} data-view={view.id}>
                                    <button
                                        type="button"
                                        className="sys-drawer-item"
                                        onClick={() => {
                                            close();
                                            void clientRuntime.focusView(view.id);
                                        }}
                                    >
                                        {entry && current ? <AppIcon zone={current} entry={entry} size={28} /> : <Avatar src={null} name={name} size={28} shape="square" />}
                                        <span>{name}</span>
                                    </button>
                                    {tabOfView(view.id) ? null : (
                                        <IconButton label={t("container.close_app", { app: name })} onClick={() => void clientRuntime.closeView(view.id)}>
                                            <X size={16} />
                                        </IconButton>
                                    )}
                                </div>
                            );
                        })
                    ) : (
                        <p className="sys-drawer-empty">{t("container.none_open")}</p>
                    )}
                </div>
                <nav className="sys-drawer-nav sys-drawer-foot">
                    <button type="button" className="sys-drawer-item" onClick={() => go("/main/setting")} data-testid="drawer-settings">
                        <Settings size={20} aria-hidden="true" />
                        <span>{t("container.settings")}</span>
                    </button>
                    <button type="button" className="sys-drawer-item" onClick={() => go("/main/setting/about")} data-testid="drawer-system-info">
                        <Info size={20} aria-hidden="true" />
                        <span>{t("container.system_info")}</span>
                    </button>
                </nav>
            </aside>
        </div>
    );
};
