import { useCallback, useMemo, useRef, useState } from "react";
import { AUTO_REGION, probeSnRegion, registrationRegion, type RegionProbeResult } from "./snRegion";

export interface SnRegion {
    result: RegionProbeResult | null;
    running: boolean;
    /** The measurement could not be made at all (no list, no network). */
    failed: boolean;
    preference: string;
    choose: (preference: string) => void;
    /** Measures once; `force` measures again. */
    measure: (force?: boolean) => void;
    /** The region to register with, waiting for a measurement still under way. */
    resolve: () => Promise<string | null>;
}

export function useSnRegion(): SnRegion {
    const [result, setResult] = useState<RegionProbeResult | null>(null);
    const [running, setRunning] = useState(false);
    const [failed, setFailed] = useState(false);
    const [preference, setPreference] = useState(AUTO_REGION);
    const inFlight = useRef<Promise<RegionProbeResult | null> | null>(null);
    const latest = useRef<RegionProbeResult | null>(null);

    const run = useCallback((force: boolean): Promise<RegionProbeResult | null> => {
        if (inFlight.current) return inFlight.current;
        if (!force && latest.current) return Promise.resolve(latest.current);
        setRunning(true);
        setFailed(false);
        const promise: Promise<RegionProbeResult | null> = probeSnRegion()
            .then((next) => {
                latest.current = next;
                setResult(next);
                return next;
            })
            .catch((error) => {
                console.warn("[SN] region measurement failed", error);
                setFailed(true);
                return latest.current;
            })
            .finally(() => {
                if (inFlight.current === promise) {
                    inFlight.current = null;
                    setRunning(false);
                }
            });
        inFlight.current = promise;
        return promise;
    }, []);

    const measure = useCallback((force = false) => void run(force), [run]);

    const resolve = useCallback(async () => {
        if (preference !== AUTO_REGION) return preference;
        return registrationRegion(preference, latest.current ?? (await run(false)));
    }, [preference, run]);

    return useMemo(
        () => ({ result, running, failed, preference, choose: setPreference, measure, resolve }),
        [result, running, failed, preference, measure, resolve]
    );
}
