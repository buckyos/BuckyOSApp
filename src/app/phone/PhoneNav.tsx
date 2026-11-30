import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Bell, House, MessageCircle, Newspaper, Plus, Settings } from "lucide-react";
import { badgeLabel } from "@buckyos-desktop/activity/model.ts";
import { nextScrollHide, scrollHideStart, watchScrollWithin } from "@buckyos-desktop/appframe/scrollHide.ts";
import { footerMetrics } from "@buckyos-desktop/appframe/metrics.ts";
import { CreateSheet } from "../../features/create/CreateSheet";
import { useKeyboardOpen } from "../../features/container/insets";
import { clientRuntime } from "../../features/content/clientRuntime";
import { overlays } from "../../features/content/mobileViews";
import { navStepsAside, tabViewId, type PhoneTab } from "../../features/content/phoneTabs";
import { useBlock } from "../../features/content/useOverlay";
import { useRuntime } from "../../features/content/useRuntime";
import { resetFeed, useMobileFeed } from "../../features/feed/mobileFeed";
import { useCounts } from "../../features/notify/useUnread";
import { useZones } from "../../features/zone/ZoneContext";
import { useI18n } from "../../i18n";
import { PHONE_PATHS } from "./paths";
import "../../features/container/container.css";

/** Where the floating tabs are when they show: what the toasts stay above (`--phone-nav-offset`). */
const NAV_OFFSET = `calc(${footerMetrics.height}px + max(var(--mobile-system-bottom), ${footerMetrics.minBottom}px) + ${footerMetrics.lift}px)`;

/** The Zone page a tab shows in a view; null on the client's own pages. */
function tabOf(pathname: string, feed: "homestation" | "activity"): PhoneTab | null {
    if (pathname === PHONE_PATHS.home || pathname === "/main") return "desktop";
    if (pathname === PHONE_PATHS.messagehub) return "messagehub";
    if (pathname === PHONE_PATHS.feed && feed === "homestation") return "homestation";
    return null;
}

/** The tabs step aside while the page shown scrolls on: a view's page reports it, a page of the client is watched. */
function useScrolledAway(pathname: string, viewId: string | null): boolean {
    const { scrolls } = useRuntime();
    const [own, setOwn] = React.useState(false);
    React.useEffect(() => {
        setOwn(false);
        if (viewId) return;
        const root = document.querySelector(".shell-content");
        if (!root) return;
        let state = scrollHideStart();
        return watchScrollWithin(root, (sample) => {
            state = nextScrollHide(state, sample);
            setOwn(state.hidden);
        });
    }, [pathname, viewId]);
    return viewId ? scrolls[viewId]?.hidden ?? false : own;
}

/** The phone's navigation: a floating glass capsule over the end of the page (proposals/mobile-app-frame §3.4). */
export const PhoneNav: React.FC = () => {
    const { t } = useI18n();
    const navigate = useNavigate();
    const { pathname } = useLocation();
    const { current } = useZones();
    const { mode } = useMobileFeed(current);
    const { open, unread } = useCounts(current);
    const [creating, setCreating] = React.useState(false);
    const navRef = React.useRef<HTMLElement | null>(null);
    const tab = tabOf(pathname, mode);
    const viewId = tab && current ? tabViewId(current.did, tab) : null;
    const keyboard = useKeyboardOpen();
    const { headers } = useRuntime();
    const scrolledAway = useScrolledAway(pathname, viewId);
    const hidden = scrolledAway || keyboard || navStepsAside(tab, viewId ? headers[viewId] : undefined);
    useBlock(navRef, !hidden);

    React.useEffect(() => {
        const root = document.documentElement;
        root.style.setProperty("--phone-nav-offset", hidden ? "var(--mobile-system-bottom)" : NAV_OFFSET);
        return () => {
            root.style.removeProperty("--phone-nav-offset");
        };
    }, [hidden]);

    const item = (path: string, label: string, Icon: typeof House, badge = 0, onGo?: () => void) => {
        const active = pathname === path || (path === PHONE_PATHS.home && pathname === "/main");
        return (
            <button
                key={path}
                type="button"
                className={`tab ${active ? "active" : ""}`}
                aria-current={active ? "page" : undefined}
                aria-label={badge > 0 ? t("tabs.unread", { tab: label, count: badgeLabel(badge) }) : undefined}
                data-tab={path}
                onClick={() => {
                    onGo?.();
                    // The tab shown again: its bars come back.
                    if (active && viewId) clientRuntime.scrolled(viewId);
                    navigate(path);
                }}
            >
                <span className="tab-icon">
                    <Icon size={22} strokeWidth={1.8} aria-hidden="true" />
                    {badge > 0 ? <span className="ui-badge">{badgeLabel(badge)}</span> : null}
                </span>
                <span className="tab-label">{label}</span>
            </button>
        );
    };

    return (
        <nav
            ref={navRef}
            className="tabbar phone-nav"
            aria-label={t("tabs.label")}
            data-hidden={hidden || undefined}
            inert={hidden || undefined}
            data-testid="phone-nav"
            onTransitionEnd={() => overlays.update()}
        >
            {item(PHONE_PATHS.home, t("tabs.home"), House)}
            {item(PHONE_PATHS.messagehub, t("phone.messages"), MessageCircle, unread)}
            <button
                type="button"
                className="tab-plus"
                aria-label={t("phone.create")}
                aria-haspopup="dialog"
                disabled={current?.session.state !== "signed_in"}
                onClick={() => setCreating(true)}
                data-testid="create"
            >
                <span>
                    <Plus size={22} strokeWidth={2.2} aria-hidden="true" />
                </span>
            </button>
            {item(PHONE_PATHS.feed, t("phone.feed"), mode === "activity" ? Bell : Newspaper, open, () => current && pathname !== PHONE_PATHS.feed && resetFeed(current))}
            {item(PHONE_PATHS.settings, t("tabs.setting"), Settings)}
            {current ? <CreateSheet open={creating} zone={current} onClose={() => setCreating(false)} /> : null}
        </nav>
    );
};
