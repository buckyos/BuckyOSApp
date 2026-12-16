import React from "react";
import { NotebookTabs } from "lucide-react";
import { Avatar } from "../../components/ui/Avatar";
import { useI18n } from "../../i18n";
import { useZoneImage } from "../zone/images";
import { zoneIdentityKey, type ZoneView } from "../zone/types";
import { appName, type AppEntry } from "./catalog";
import "./apps.css";

/** A system app's picture is public; an installed app's is fetched with the client's own session. */
export const AppIcon: React.FC<{ zone: ZoneView; entry: AppEntry; size: number }> = ({ zone, entry, size }) => {
    const { contentLocale: locale } = useI18n();
    const fetched = useZoneImage(entry.kind === "app" ? zone.did : null, zone.host, entry.icon, entry.workspace ? zoneIdentityKey(zone) : "");
    if (entry.workspace && !fetched) {
        return (
            <span className="ui-avatar" data-shape="square" aria-hidden="true" style={{ width: size, height: size, background: entry.workspaceColor, color: "#fff" }}>
                <NotebookTabs size={size / 2} />
            </span>
        );
    }
    return (
        <Avatar
            src={entry.kind === "system" ? entry.icon : fetched}
            color={entry.workspaceColor}
            name={appName(entry, locale)}
            id={entry.id}
            size={size}
            shape="square"
        />
    );
};

interface AppTileProps extends Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> {
    zone: ZoneView;
    entry: AppEntry;
    /** A window of the app is open: marked in the Zone's color. */
    running?: boolean;
    onOpen: () => void;
}

/** One app of a launcher grid. */
export const AppTile = React.forwardRef<HTMLButtonElement, React.PropsWithChildren<AppTileProps>>(function AppTile(
    { zone, entry, running = false, onOpen, className, children, ...rest },
    ref
) {
    const { t, contentLocale: locale } = useI18n();
    const name = appName(entry, locale);
    return (
        <button
            {...rest}
            ref={ref}
            type="button"
            className={className ? `app-tile ${className}` : "app-tile"}
            title={name}
            onClick={onOpen}
            data-app={entry.id}
        >
            <span className="app-tile-icon">
                <AppIcon zone={zone} entry={entry} size={44} />
                {running ? <span className="app-tile-running" role="img" aria-label={t("apps.running")} /> : null}
            </span>
            <span className="app-tile-name">{name}</span>
            {children}
        </button>
    );
});

export const AppGridSkeleton: React.FC<{ count: number }> = ({ count }) => (
    <div className="app-grid" aria-hidden="true">
        {Array.from({ length: count }, (_, index) => (
            <span key={index} className="app-tile app-tile-loading">
                <span className="app-tile-icon" />
                <span className="app-tile-name" />
            </span>
        ))}
    </div>
);
