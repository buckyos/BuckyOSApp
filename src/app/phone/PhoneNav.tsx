import React from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Bell, House, MessageCircle, Newspaper, Plus, Settings } from "lucide-react";
import { badgeLabel } from "@buckyos/desktop-shared/activity/model";
import { nextScrollHide, scrollHideStart, watchScrollWithin } from "@buckyos/desktop-shared/appframe/scrollHide";
import { footerMetrics } from "@buckyos/desktop-shared/appframe/metrics";
import { CreateSheet } from "../../features/create/CreateSheet";
import { useKeyboardOpen } from "../../features/container/insets";
import { clientRuntime } from "../../features/content/clientRuntime";
import { overlays } from "../../features/content/mobileViews";
import { navStepsAside, tabViewId, type PhoneTab } from "../../features/content/phoneTabs";
import { useBlock, useGlass } from "../../features/content/useOverlay";
import { useRuntime } from "../../features/content/useRuntime";
import { resetFeed, useMobileFeed } from "../../features/feed/mobileFeed";
import { useCounts } from "../../features/notify/useUnread";
import { useZones } from "../../features/zone/ZoneContext";
import { useI18n } from "../../i18n";
import { isIosShell } from "../../utils/platform";
import { PHONE_PATHS } from "./paths";
import { BellFill, GearFill, HouseFill, MessageFill, NewspaperFill } from "./tabGlyphs";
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

type Glyph = React.FC<{ size?: number }>;

/** The order of the capsule's places; the plus is the middle one. */
const SLOTS = [PHONE_PATHS.home, PHONE_PATHS.messagehub, null, PHONE_PATHS.feed, PHONE_PATHS.settings] as const;

/** The phone's navigation: a floating glass capsule over the end of the page (proposals/mobile-app-frame §3.4).
 * On iOS it is the system's tab bar: Liquid Glass (drawn natively over a content view, `useGlass`), filled
 * glyphs, and a lens that slides to the tab shown. */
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
    const { headers, views, front } = useRuntime();
    const scrolledAway = useScrolledAway(pathname, viewId);
    const hidden = scrolledAway || keyboard || navStepsAside(tab, viewId ? headers[viewId] : undefined);
    const ios = isIosShell();
    // Over the tab's view (no app in front) a CSS blur sees nothing of it: iOS draws the glass below this page.
    const overView = viewId !== null && !front && views.some((view) => view.id === viewId);
    useBlock(navRef, !hidden);
    useGlass(navRef, "nav", overView && !hidden);
    const isActive = (path: string) => pathname === path || (path === PHONE_PATHS.home && pathname === "/main");
    const lens = SLOTS.findIndex((path) => path !== null && isActive(path));

    React.useEffect(() => {
        const root = document.documentElement;
        root.style.setProperty("--phone-nav-offset", hidden ? "var(--mobile-system-bottom)" : NAV_OFFSET);
        return () => {
            root.style.removeProperty("--phone-nav-offset");
        };
    }, [hidden]);

    const item = (path: string, label: string, Icon: typeof House, Filled: Glyph, badge = 0, onGo?: () => void) => {
        const active = isActive(path);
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
                    {ios ? <Filled size={22} /> : <Icon size={22} strokeWidth={1.8} aria-hidden="true" />}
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
            data-ios={ios || undefined}
            data-native-glass={(ios && overView) || undefined}
            inert={hidden || undefined}
            data-testid="phone-nav"
            onTransitionEnd={() => overlays.update()}
        >
            {ios && lens >= 0 ? <span className="phone-nav-lens" style={{ "--lens": lens } as React.CSSProperties} aria-hidden="true" /> : null}
            {item(PHONE_PATHS.home, t("tabs.home"), House, HouseFill)}
            {item(PHONE_PATHS.messagehub, t("phone.messages"), MessageCircle, MessageFill, unread)}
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
            {item(
                PHONE_PATHS.feed,
                t("phone.feed"),
                mode === "activity" ? Bell : Newspaper,
                mode === "activity" ? BellFill : NewspaperFill,
                open,
                () => current && pathname !== PHONE_PATHS.feed && resetFeed(current)
            )}
            {item(PHONE_PATHS.settings, t("tabs.setting"), Settings, GearFill)}
            {current ? <CreateSheet open={creating} zone={current} onClose={() => setCreating(false)} /> : null}
        </nav>
    );
};
