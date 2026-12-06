import { describe, expect, it } from "vitest";
import { AUTO_REGION, regionLatency, registrationRegion, type RegionProbeResult } from "./snRegion";

const measured: RegionProbeResult = {
    config_version: "v1",
    region: "us",
    confidence: "high",
    regions: [
        { region_id: "jp", priority: 100, score_ms: 123.4, valid_urls: 2, total_urls: 2 },
        { region_id: "us", priority: 100, score_ms: 28, valid_urls: 2, total_urls: 2 },
        { region_id: "eu-central", priority: 100, score_ms: null, valid_urls: 0, total_urls: 2 },
    ],
};

describe("the region a registration names", () => {
    it("is the nearest one measured when left automatic", () => {
        expect(registrationRegion(AUTO_REGION, measured)).toBe("us");
    });

    it("is the one the user chose", () => {
        expect(registrationRegion("jp", measured)).toBe("jp");
        expect(registrationRegion("jp", null)).toBe("jp");
    });

    it("is left to the SN when nothing could be measured", () => {
        expect(registrationRegion(AUTO_REGION, null)).toBeNull();
        expect(registrationRegion(AUTO_REGION, { ...measured, region: null, confidence: "none" })).toBeNull();
    });
});

describe("latency shown for a region", () => {
    it("is rounded, and missing when the region did not answer", () => {
        expect(regionLatency(measured, "jp")).toBe(123);
        expect(regionLatency(measured, "eu-central")).toBeNull();
        expect(regionLatency(null, "us")).toBeNull();
    });
});
