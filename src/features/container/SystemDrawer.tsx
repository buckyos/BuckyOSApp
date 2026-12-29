// The phone's system taskbar, slid out from the left by the avatar of any title row. It is the same panel as the
// Zone's own phone desktop has in a browser (buckyos `MobileTaskbar`, proposals/mobile-app-frame §3.7): a floating
// panel clear of the top and bottom of the screen with the avatar on its top edge (the account and the Zone switch),
// All apps, the open apps (a long press closes one), the Zone's load (tap for details) and Home.
import React from "react";
import { useNavigate } from "react-router-dom";
import { Grip, House } from "lucide-react";
import { footerMetrics, headerMetrics, taskbarMetrics } from "@buckyos/desktop-shared/appframe/metrics";
import { Avatar } from "../../components/ui/Avatar";
import { Menu } from "../../components/ui/Menu";
import { useI18n } from "../../i18n";
import { appName, findApp } from "../apps/catalog";
import { AppIcon } from "../apps/AppTile";
import { clientRuntime } from "../content/clientRuntime";
import { tabOfView, tabViewId } from "../content/phoneTabs";
import type { ViewInfo } from "../content/types";
import { useBack, useOverlay } from "../content/useOverlay";
import { useRuntime } from "../content/useRuntime";
import { percent, useMetrics } from "../home/metrics";
import { StatusCard } from "../home/StatusCard";
import { useAccountAvatar } from "../zone/accountAvatar";
import { AccountArea } from "../zone/AccountArea";
import type { ZoneView } from "../zone/types";
import { useZones } from "../zone/ZoneContext";
import { openApps } from "./openApps";
import { systemDrawer, useSystemDrawer } from "./drawer";
import "./container.css";

const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 12;

/** The shared sizes (`taskbarMetrics`), and where the panel sits: from the middle of the title row to level with the tabs' bottom. */
const railStyle = {
    "--rail-side": `${taskbarMetrics.side}px`,
    "--rail-width": `${taskbarMetrics.width}px`,
    "--rail-radius": `${taskbarMetrics.radius}px`,
    "--rail-avatar": `${taskbarMetrics.avatar}px`,
    "--rail-button": `${taskbarMetrics.button}px`,
    "--rail-gap": `${taskbarMetrics.popupGap}px`,
    "--rail-top": `calc(var(--mobile-system-top) + ${headerMetrics.controlRow / 2}px)`,
    "--rail-bottom": `calc(max(var(--mobile-system-bottom), ${footerMetrics.minBottom}px) + ${footerMetrics.lift}px)`,
} as React.CSSProperties;

type Card = "account" | "status";

const RailButton: React.FC<
    React.PropsWithChildren<{ label: string; onClick: () => void; selected?: boolean; testId?: string } & React.HTMLAttributes<HTMLButtonElement>>
> = ({ label, onClick, selected, testId, children, ...rest }) => (
    <button {...rest} type="button" className="sys-rail-button" aria-label={label} data-selected={selected || undefined} data-testid={testId} onClick={onClick}>
        {children}
    </button>
);

/** A touch held still on an open app: its menu. The click that follows it is swallowed. */
function useLongPress(onLongPress: (element: HTMLElement, point: { x: number; y: number }) => void) {
    const timer = React.useRef<number | null>(null);
    const fired = React.useRef(false);
    const origin = React.useRef({ x: 0, y: 0 });
    const cancel = React.useCallback(() => {
        if (timer.current !== null) window.clearTimeout(timer.current);
        timer.current = null;
    }, []);
    React.useEffect(() => cancel, [cancel]);
    const handlers = {
        onPointerDown: (event: React.PointerEvent<HTMLElement>) => {
            fired.current = false;
            if (event.pointerType === "mouse") return;
            cancel();
            const element = event.currentTarget;
            const point = { x: event.clientX, y: event.clientY };
            origin.current = point;
            timer.current = window.setTimeout(() => {
                timer.current = null;
                fired.current = true;
                onLongPress(element, point);
            }, LONG_PRESS_MS);
        },
        onPointerMove: (event: React.PointerEvent<HTMLElement>) => {
            if (timer.current === null) return;
            if (Math.hypot(event.clientX - origin.current.x, event.clientY - origin.current.y) > LONG_PRESS_SLOP) cancel();
        },
        onPointerUp: cancel,
        onPointerCancel: cancel,
    };
    const consume = () => {
        const was = fired.current;
        fired.current = false;
        return was;
    };
    return { handlers, consume };
}

/** Two lines of the Zone's load, as the browser's taskbar shows them. */
const RailStatus: React.FC<{ zone: ZoneView }> = ({ zone }) => {
    const { t } = useI18n();
    const state = useMetrics(zone);
    const metrics = state.kind === "ready" ? state.metrics : null;
    const lines = [
        { label: t("home.cpu"), value: metrics ? `${percent(metrics.cpu?.usagePercent)}%` : "--" },
        { label: t("container.memory_short"), value: metrics ? `${percent(metrics.memory?.usagePercent)}%` : "--" },
    ];
    return (
        <span className="sys-rail-status-lines">
            {lines.map((line) => (
                <span key={line.label}>
                    <span className="sys-rail-status-label">{line.label}</span>
                    <b>{line.value}</b>
                </span>
            ))}
        </span>
    );
};

export const SystemDrawer: React.FC = () => {
    const { t, contentLocale } = useI18n();
    const navigate = useNavigate();
    const open = useSystemDrawer();
    const { current } = useZones();
    const { views, front } = useRuntime();
    const account = useAccountAvatar();
    const [card, setCard] = React.useState<Card | null>(null);
    const [menu, setMenu] = React.useState<{ view: ViewInfo; at: { x: number; y: number } } | null>(null);
    const cardRef = React.useRef<HTMLDivElement | null>(null);
    const avatarRef = React.useRef<HTMLButtonElement | null>(null);
    const statusRef = React.useRef<HTMLButtonElement | null>(null);

    const close = React.useCallback(() => {
        setCard(null);
        setMenu(null);
        systemDrawer.close();
    }, []);
    useOverlay(open, close);
    useBack(open && card !== null, () => setCard(null));
    React.useEffect(() => {
        if (!open) return;
        const onKey = (event: KeyboardEvent) => {
            if (event.key !== "Escape" || menu) return;
            if (card) setCard(null);
            else close();
        };
        // A card goes when a tap misses it and its button.
        const onPointerDown = (event: PointerEvent) => {
            const target = event.target as Node;
            if (!card || [cardRef.current, card === "account" ? avatarRef.current : statusRef.current].some((element) => element?.contains(target))) return;
            setCard(null);
        };
        window.addEventListener("keydown", onKey);
        document.addEventListener("pointerdown", onPointerDown, true);
        return () => {
            window.removeEventListener("keydown", onKey);
            document.removeEventListener("pointerdown", onPointerDown, true);
        };
    }, [open, card, menu, close]);

    const go = (path: string) => {
        close();
        clientRuntime.minimize();
        navigate(path);
    };
    // The Zone's desktop (Home) has the list of all apps.
    const allApps = () => {
        go("/main/home");
        if (!current) return;
        const home = tabViewId(current.did, "desktop");
        if (views.some((view) => view.id === home)) clientRuntime.frames.headerEvent(home, { kind: "menu", id: "all-apps" });
    };
    const catalog = current ? clientRuntime.open.cachedCatalog(current) : undefined;
    // A tab's view can be gone to, not closed: it is one of the tabs.
    const apps = current ? openApps(views, current.did) : [];
    const nameOf = (view: ViewInfo) => {
        const entry = catalog && findApp(catalog, view.appInstance);
        return entry ? appName(entry, contentLocale) : view.app;
    };
    const press = useLongPress((element) => {
        const view = apps.find((candidate) => candidate.id === element.dataset.view);
        const rect = element.getBoundingClientRect();
        if (view && !tabOfView(view.id)) setMenu({ view, at: { x: rect.right + 8, y: rect.top } });
    });

    return (
        <div className="sys-drawer" data-open={open || undefined} aria-hidden={!open} inert={!open} data-testid="system-drawer" style={railStyle}>
            <button type="button" className="sys-drawer-scrim" aria-label={t("ui.close")} onClick={close} tabIndex={-1} />
            <aside className="sys-rail" aria-label={t("container.drawer")} data-testid="system-drawer-panel">
                <button
                    ref={avatarRef}
                    type="button"
                    className="sys-rail-avatar"
                    aria-label={account.name}
                    aria-expanded={card === "account"}
                    onClick={() => setCard((value) => (value === "account" ? null : "account"))}
                    data-testid="drawer-avatar"
                >
                    <Avatar src={account.src} name={account.name} id={account.id} size={taskbarMetrics.avatar} />
                </button>
                <div className="sys-rail-group">
                    <RailButton label={t("container.all_apps")} onClick={allApps} testId="drawer-all-apps">
                        <Grip size={20} aria-hidden="true" />
                    </RailButton>
                    <span className="sys-rail-divider" />
                </div>
                <nav className="sys-rail-apps" aria-label={t("container.open_apps")} data-testid="drawer-apps">
                    {apps.map((view) => {
                        const entry = catalog && findApp(catalog, view.appInstance);
                        const name = nameOf(view);
                        return (
                            <RailButton
                                key={view.id}
                                label={name}
                                selected={view.id === front}
                                data-view={view.id}
                                {...press.handlers}
                                onContextMenu={(event) => {
                                    event.preventDefault();
                                    if (!tabOfView(view.id)) setMenu({ view, at: { x: event.clientX, y: event.clientY } });
                                }}
                                onClick={() => {
                                    if (press.consume()) return;
                                    close();
                                    void clientRuntime.focusView(view.id);
                                }}
                            >
                                <span className="sys-rail-mark" data-front={view.id === front || undefined} aria-hidden="true" />
                                {entry && current ? (
                                    <AppIcon zone={current} entry={entry} size={taskbarMetrics.appIcon} />
                                ) : (
                                    <Avatar src={null} name={name} size={taskbarMetrics.appIcon} shape="square" />
                                )}
                            </RailButton>
                        );
                    })}
                </nav>
                <div className="sys-rail-group">
                    <span className="sys-rail-divider" />
                    {current ? (
                        <button
                            ref={statusRef}
                            type="button"
                            className="sys-rail-status"
                            aria-label={t("home.status")}
                            aria-expanded={card === "status"}
                            data-held={card === "status" || undefined}
                            onClick={() => setCard((value) => (value === "status" ? null : "status"))}
                            data-testid="drawer-status"
                        >
                            {open ? <RailStatus zone={current} /> : null}
                        </button>
                    ) : null}
                    <RailButton label={t("container.home")} onClick={() => go("/main/home")} testId="drawer-home">
                        <House size={20} aria-hidden="true" />
                    </RailButton>
                </div>
            </aside>
            {open && card === "account" ? (
                <div ref={cardRef} className="sys-rail-card" data-card="account" data-testid="drawer-account">
                    <AccountArea />
                </div>
            ) : null}
            {open && card === "status" && current ? (
                <div ref={cardRef} className="sys-rail-card" data-card="status" data-testid="drawer-status-card">
                    <StatusCard zone={current} />
                </div>
            ) : null}
            <Menu
                at={menu?.at ?? null}
                label={menu ? nameOf(menu.view) : ""}
                onClose={() => setMenu(null)}
                items={
                    menu
                        ? [
                              {
                                  id: "close",
                                  label: t("container.close_app", { app: nameOf(menu.view) }),
                                  tone: "danger",
                                  onSelect: () => {
                                      setMenu(null);
                                      void clientRuntime.closeView(menu.view.id);
                                  },
                              },
                          ]
                        : []
                }
            />
        </div>
    );
};
