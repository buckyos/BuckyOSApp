import React from "react";
import { useNavigate } from "react-router-dom";
import type { HeaderEvent } from "buckyos/app-frame";
import { headerKind, headerModel, type HeaderMenuEntry } from "@buckyos/desktop-shared/appframe/header";
import { useI18n } from "../../i18n";
import { findApp } from "../apps/catalog";
import { useCatalog } from "../apps/useCatalog";
import { clientRuntime } from "../content/clientRuntime";
import type { MobileView } from "../content/mobileViews";
import { useRuntime } from "../content/useRuntime";
import { useZones } from "../zone/ZoneContext";
import { zoneTitle, type ZoneView } from "../zone/types";
import { backInView } from "./back";
import { useKeyboardOpen, useSystemInset } from "./insets";
import { useStage } from "./stage";
import { SystemHeader } from "./SystemHeader";
import { ViewCover } from "./ViewCover";
import "./container.css";

/** Phone: the app in front, over everything else of the client. */
export const AppContainer: React.FC = () => {
    const { views, front } = useRuntime();
    const { zones } = useZones();
    const view = views.find((candidate) => candidate.id === front) as MobileView | undefined;
    const zone = view && zones.find((candidate) => candidate.did === view.zone);
    return view && zone ? <Container key={view.id} view={view} zone={zone} /> : null;
};

const CLOSE = "close";

/**
 * The app's view runs to the bottom of the screen, and to its top under an immersive row; the page is
 * told what covers it (`frame.insets`) and pads for it. A standard row sits above the view.
 */
const Container: React.FC<{ view: MobileView; zone: ZoneView }> = ({ view, zone }) => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const { headers, scrolls } = useRuntime();
    const { zones } = useZones();
    const { catalog } = useCatalog(zone);
    const stageRef = React.useRef<HTMLDivElement | null>(null);
    useStage(stageRef, view.id);
    const bottom = useSystemInset("bottom");
    // Typing, the view ends where the keyboard begins (or lies under it): the home indicator no longer covers it.
    const keyboard = useKeyboardOpen();
    // Null until the row has measured itself: a 0 first would put the page under the row for a moment, or for good
    // when the two messages reach it the other way round.
    const [rowHeight, setRowHeight] = React.useState<number | null>(null);

    const header = headers[view.id] ?? {};
    const kind = headerKind(catalog ? findApp(catalog, view.appInstance)?.window.mobile_header : undefined);
    const model = headerModel(header, {
        kind,
        fallbackTitle: view.title || view.app,
        mainWindow: !view.windowPath,
        canGoBack: header.back === true,
        zone: zones.length > 1 ? { name: zoneTitle(zone) } : null,
        systemMenu: [{ id: CLOSE, label: t("container.close") }],
        minimize: true,
    });
    const scroll = scrolls[view.id];

    React.useEffect(() => {
        if (kind === "immersive" && rowHeight === null) return;
        clientRuntime.frames.setInsets(view.id, { top: kind === "immersive" ? (rowHeight ?? 0) : 0, bottom: keyboard ? 0 : bottom });
    }, [view.id, kind, rowHeight, bottom, keyboard]);

    const minimize = () => {
        clientRuntime.minimize();
        navigate("/main/home");
    };
    const back = async () => {
        if (!(await backInView(view.id))) minimize();
    };
    const onEvent = (event: HeaderEvent) => clientRuntime.frames.headerEvent(view.id, event);
    const onMenu = (entry: Extract<HeaderMenuEntry, { item: unknown }>) => {
        if (entry.source === "app") onEvent({ kind: "menu", id: entry.item.id });
        else if (entry.item.id === CLOSE) void clientRuntime.closeView(view.id);
    };
    const row = (
        <SystemHeader
            model={model}
            onBack={() => void back()}
            onMinimize={minimize}
            onEvent={onEvent}
            onMenu={onMenu}
            scrolled={(scroll?.top ?? 0) > 0}
            secondRowHidden={scroll?.hidden ?? false}
            overView={kind === "immersive"}
            onHeight={setRowHeight}
            testId="container-header"
        />
    );

    return (
        <div
            className="app-container"
            data-style={kind}
            data-testid="app-container"
            style={zone.accent ? ({ "--zone-accent": zone.accent } as React.CSSProperties) : undefined}
        >
            {kind === "standard" ? row : null}
            <div className="container-stage" ref={stageRef}>
                <ViewCover view={view} />
            </div>
            {kind === "immersive" ? row : null}
        </div>
    );
};
