import { invoke } from "@tauri-apps/api/core";

export type RegionConfidence = "high" | "low" | "none";

export interface RegionMeasurement {
    region_id: string;
    priority: number;
    score_ms: number | null;
    valid_urls: number;
    total_urls: number;
}

/** What `probe_sn_region` measured. `region` is the nearest one; null when nothing answered. */
export interface RegionProbeResult {
    config_version: string | null;
    region: string | null;
    confidence: RegionConfidence;
    regions: RegionMeasurement[];
}

export const AUTO_REGION = "auto";

export function probeSnRegion(): Promise<RegionProbeResult> {
    return invoke<RegionProbeResult>("probe_sn_region");
}

/** The region a registration names: the one chosen, else the nearest measured; null leaves it to the SN. */
export function registrationRegion(preference: string, result: RegionProbeResult | null): string | null {
    if (preference !== AUTO_REGION) return preference;
    return result?.region ?? null;
}

export function regionLatency(result: RegionProbeResult | null, regionId: string): number | null {
    const score = result?.regions.find((region) => region.region_id === regionId)?.score_ms;
    return typeof score === "number" ? Math.round(score) : null;
}
