import React from "react";
import { useNavigate } from "react-router-dom";
import { MessageCircle } from "lucide-react";
import type { HeaderEvent, HeaderMenuItem } from "buckyos/app-frame";
import { headerModel, type HeaderMenuEntry } from "@buckyos/desktop-shared/appframe/header";
import { footerInset } from "@buckyos/desktop-shared/appframe/metrics";
import { Button } from "../../components/ui/Button";
import { Empty, Notice, Spinner } from "../../components/ui/States";
import { useCatalog } from "../../features/apps/useCatalog";
import { useKeyboardOpen, useSystemInset } from "../../features/container/insets";
import { useStage } from "../../features/container/stage";
import { CLIENT_TITLE_ITEM, SystemHeader } from "../../features/container/SystemHeader";
import { ViewCover } from "../../features/container/ViewCover";
import { clientRuntime } from "../../features/content/clientRuntime";
import { failureText, type FailureTold } from "../../features/content/openFailure";
import { hideViews, type MobileView } from "../../features/content/mobileViews";
import { navStepsAside, tabViewId, type PhoneTab } from "../../features/content/phoneTabs";
import { useBlock } from "../../features/content/useOverlay";
import { useRuntime } from "../../features/content/useRuntime";
import { SessionNotice } from "../../features/zone/SessionNotice";
import { useZones } from "../../features/zone/ZoneContext";
import { zoneTitle, type ZoneView } from "../../features/zone/types";
import { useI18n } from "../../i18n";
import "../../features/container/container.css";

/** Items the client puts at the start of a tab's title menu (the feed's choice of what to show). */
export interface TabTitleMenu {
    items: HeaderMenuItem[];
    onSelect: (id: string) => void;
}

const CLIENT = CLIENT_TITLE_ITEM;
const SETTINGS = "settings";
const SYSTEM_INFO = "system-info";

/**
 * A tab of the navigation that shows one of the Zone's pages: Home (the Zone's desktop), messages or the
 * feed. The view runs from the top of the screen to its bottom, under the immersive title row and the
 * floating tabs; the page is told what they cover.
 */
export const PhoneTabPage: React.FC<{
    tab: PhoneTab;
    title: string;
    titleMenu?: TabTitleMenu;
}> = ({ tab, title, titleMenu }) => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const { current } = useZones();
    return (
        <div className="phone-tab" data-testid={`tab-${tab}`}>
            {current ? (
                <ZoneTab key={`${current.did}|${tab}`} zone={current} tab={tab} title={title} titleMenu={titleMenu} />
            ) : (
                <div className="phone-message">
                    <Empty icon={<MessageCircle size={26} strokeWidth={1.6} />} title={t("zones.none")} text={t(`phone.no_zone_${tab}`)}>
                        <Button onClick={() => navigate("/main/home")}>{t("zones.to_home")}</Button>
                    </Empty>
                </div>
            )}
        </div>
    );
};

const ZoneTab: React.FC<{
    zone: ZoneView;
    tab: PhoneTab;
    title: string;
    titleMenu?: TabTitleMenu;
}> = ({ zone, tab, title, titleMenu }) => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const { views, front, leaving, headers, scrolls } = useRuntime();
    const { zones } = useZones();
    const id = tabViewId(zone.did, tab);
    const view = views.find((candidate) => candidate.id === id) as MobileView | undefined;
    const ready = zone.session.state === "signed_in";
    const [failed, setFailed] = React.useState<FailureTold | null>(null);
    const stageRef = React.useRef<HTMLDivElement | null>(null);
    const alive = React.useRef(true);
    const opening = React.useRef(false);
    const bottom = useSystemInset("bottom");
    const keyboard = useKeyboardOpen();
    // Null until the row has measured itself (see AppContainer): coming back to the tab sends nothing new.
    const [rowHeight, setRowHeight] = React.useState<number | null>(null);
    // An app in front covers this page; its view has the stage.
    useStage(stageRef, view && !front ? view.id : null);

    React.useEffect(() => {
        alive.current = true;
        return () => {
            alive.current = false;
        };
    }, []);

    const open = React.useCallback(async () => {
        if (opening.current) return;
        opening.current = true;
        setFailed(null);
        const opened = await clientRuntime.openTab(zone.did, tab, id);
        opening.current = false;
        if (!alive.current) {
            // Left while it opened: it stays open, behind the page that is shown now.
            if (opened && !document.documentElement.hasAttribute("data-content-view")) {
                await hideViews().catch(() => undefined);
            }
            return;
        }
        if (!opened) setFailed(clientRuntime.getSnapshot().failure ?? { reason: "failed" });
    }, [zone.did, tab, id]);

    const missing = ready && !view && !front && leaving !== zone.did;
    React.useEffect(() => {
        if (missing && !failed) void open();
    }, [missing, failed, open]);

    // The tabs float over the end of the page; the room for them stays while scrolling hides them, and goes while
    // they step aside for the page (Message Hub's conversation). With the keyboard up the view ends at the keyboard
    // (or lies under it) and the tabs are hidden: nothing covers the page's end.
    const aside = navStepsAside(tab, view ? headers[view.id] : undefined);
    React.useEffect(() => {
        if (rowHeight === null) return;
        clientRuntime.frames.setInsets(id, {
            top: rowHeight,
            bottom: keyboard ? 0 : aside ? bottom : footerInset(bottom),
        });
    }, [id, rowHeight, bottom, aside, keyboard]);
    // Coming back to the tab: its bars show again.
    React.useEffect(() => clientRuntime.scrolled(id), [id]);

    const header = view ? (headers[view.id] ?? {}) : {};
    const home = tab === "desktop";
    const pageTitleMenu = header.title_menu ?? [];
    const model = headerModel(
        {
            ...header,
            ...(home ? { title: "" } : {}),
            title_menu: [
                ...(titleMenu?.items.map((item) => ({
                    ...item,
                    id: CLIENT + item.id,
                })) ?? []),
                ...pageTitleMenu,
            ],
        },
        {
            kind: "immersive",
            fallbackTitle: home ? "" : title,
            mainWindow: true,
            canGoBack: header.back === true,
            zone: zones.length > 1 ? { name: zoneTitle(zone) } : null,
            systemMenu: home
                ? [
                      { id: SETTINGS, label: t("container.settings"), icon: "settings" },
                      {
                          id: SYSTEM_INFO,
                          label: t("container.system_info"),
                          icon: "info",
                      },
                  ]
                : [],
            minimize: false,
        }
    );
    const onEvent = (event: HeaderEvent) => {
        if (event.kind === "title" && event.id?.startsWith(CLIENT)) titleMenu?.onSelect(event.id.slice(CLIENT.length));
        else if (view) clientRuntime.frames.headerEvent(view.id, event);
    };
    const onMenu = (entry: Extract<HeaderMenuEntry, { item: unknown }>) => {
        if (entry.source === "app") onEvent({ kind: "menu", id: entry.item.id });
        else navigate(entry.item.id === SETTINGS ? "/main/setting" : "/main/setting/about");
    };
    const scroll = scrolls[id];

    if (view) {
        return (
            <div className="phone-stage" ref={stageRef}>
                <ViewCover view={view} />
                <SystemHeader
                    model={model}
                    onBack={() => void clientRuntime.frames.back(view.id)}
                    onEvent={onEvent}
                    onMenu={onMenu}
                    scrolled={(scroll?.top ?? 0) > 0}
                    secondRowHidden={scroll?.hidden ?? false}
                    overView={!front}
                    onHeight={setRowHeight}
                    testId={`tab-header-${tab}`}
                />
                {home ? <HomeBanner zone={zone} top={rowHeight ?? 0} /> : null}
            </div>
        );
    }
    // No view (the Zone is not reachable, not signed in, the view is on its way): the same row, on its own ground.
    return (
        <>
            <SystemHeader
                model={{ ...model, kind: "standard", secondRow: null }}
                onBack={() => undefined}
                onEvent={onEvent}
                onMenu={onMenu}
                testId={`tab-header-${tab}`}
            />
            <div className="phone-message">
                <SessionNotice zone={zone} />
                {ready ? (
                    failed ? (
                        <Empty
                            text={failureText(t, failed, {
                                zone: zoneTitle(zone),
                                app: tab === "messagehub" ? "Message Hub" : tab === "homestation" ? "HomeStation" : zoneTitle(zone),
                            })}
                        >
                            <Button size="sm" onClick={() => void open()}>
                                {t("ui.retry")}
                            </Button>
                        </Empty>
                    ) : (
                        <Empty>
                            <Spinner label={t("ui.loading")} />
                        </Empty>
                    )
                ) : null}
            </div>
        </>
    );
};

/** What Home has to say about the Zone itself, under its title row: the sign-in and an upgrade it needs. */
const HomeBanner: React.FC<{ zone: ZoneView; top: number }> = ({ zone, top }) => {
    const { t } = useI18n();
    const { catalog } = useCatalog(zone);
    const ref = React.useRef<HTMLDivElement | null>(null);
    const upgrade = catalog?.systemApps === "unavailable";
    const signIn = zone.session.state !== "signed_in";
    useBlock(ref, upgrade || signIn);
    if (!upgrade && !signIn) return null;
    return (
        <div ref={ref} className="home-banner" style={{ top: top + 8 }} data-testid="home-banner">
            <SessionNotice zone={zone} />
            {upgrade ? <Notice tone="warn">{t("apps.upgrade", { zone: zoneTitle(zone) })}</Notice> : null}
        </div>
    );
};
