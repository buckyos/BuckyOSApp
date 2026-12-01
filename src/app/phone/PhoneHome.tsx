import React from "react";
import { FirstZone } from "../../features/home/FirstZone";
import { AccountArea } from "../../features/zone/AccountArea";
import { useZones } from "../../features/zone/ZoneContext";
import { zoneTitle } from "../../features/zone/types";
import { PhoneTabPage } from "./PhoneTabPage";
import "../../features/container/container.css";

/**
 * Home: the Zone's own desktop (its WebUI at `/`), its pages swiped sideways, in a view of the tab. The account
 * and the Zone switch, the open apps, Settings and system information are in the system drawer (the
 * avatar). Without a Zone the client shows how to get one.
 */
const PhoneHome: React.FC = () => {
    const { current, zones, loading } = useZones();
    if (current) return <PhoneTabPage tab="desktop" title={zoneTitle(current)} />;
    return (
        <div className="shell-page ui-scroll">
            <div className="shell-page-body home-page" data-testid="phone-home">
                <AccountArea />
                {zones.length === 0 && !loading ? <FirstZone /> : null}
            </div>
        </div>
    );
};

export default PhoneHome;
