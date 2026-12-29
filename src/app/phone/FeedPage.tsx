import React from "react";
import { headerModel } from "@buckyos/desktop-shared/appframe/header";
import { badgeLabel } from "@buckyos/desktop-shared/activity/model";
import { ActivityPage } from "../../pages/main/Activity";
import { useCatalog } from "../../features/apps/useCatalog";
import { appName, findApp } from "../../features/apps/catalog";
import { SystemHeader } from "../../features/container/SystemHeader";
import { useMobileFeed } from "../../features/feed/mobileFeed";
import { useCounts } from "../../features/notify/useUnread";
import { useZones } from "../../features/zone/ZoneContext";
import { zoneTitle } from "../../features/zone/types";
import { useI18n } from "../../i18n";
import { PhoneTabPage, type TabTitleMenu } from "./PhoneTabPage";

/** The feed tab: Home Station, or everything that happened; the choice is the title's menu. */
const FeedPage: React.FC = () => {
    const { t, contentLocale } = useI18n();
    const { current, zones } = useZones();
    const { mode, choose } = useMobileFeed(current);
    const { catalog } = useCatalog(current);
    const { open } = useCounts(current);
    const station = catalog && findApp(catalog, "homestation");
    const stationName = station ? appName(station, contentLocale) : t("phone.homestation");
    const activityName = open > 0 ? `${t("phone.all_activity")} (${badgeLabel(open)})` : t("phone.all_activity");
    const titleMenu: TabTitleMenu = {
        items: [
            { id: "homestation", label: stationName, active: mode === "homestation" },
            { id: "activity", label: activityName, active: mode === "activity" },
        ],
        onSelect: (id) => choose(id === "activity" ? "activity" : "homestation"),
    };
    if (!current) return <PhoneTabPage tab="homestation" title={stationName} />;

    // "All activity" is one of the client's own pages: the same row, on its own ground.
    const bar = (actions: React.ReactNode) => (
        <SystemHeader
            model={headerModel(
                { title: t("phone.all_activity"), title_menu: titleMenu.items },
                { kind: "standard", fallbackTitle: t("phone.all_activity"), mainWindow: true, canGoBack: false, zone: zones.length > 1 ? { name: zoneTitle(current) } : null, minimize: false }
            )}
            onBack={() => undefined}
            onEvent={(event) => event.kind === "title" && event.id && titleMenu.onSelect(event.id)}
            onMenu={() => undefined}
            actions={actions}
            testId="feed-bar"
        />
    );

    return mode === "activity" ? <ActivityPage key={current.did} zone={current} header={bar} /> : <PhoneTabPage tab="homestation" title={stationName} titleMenu={titleMenu} />;
};

export default FeedPage;
