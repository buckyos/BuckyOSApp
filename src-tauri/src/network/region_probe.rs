//! How near this device is to each SN region, measured the way an OOD measures it before it
//! registers (`node_daemon/src/region_probe.rs` in buckyos): the time a TCP connection to the
//! public endpoints the SN lists for a region takes.
//!
//! A new SN account gets the relay of the region its registration names. Without one the SN picks
//! a relay from the address the request came from, which says nothing about where the user is.

use futures::stream::{self, StreamExt};
use serde::{Deserialize, Serialize};
use std::collections::HashMap;
use std::net::{IpAddr, SocketAddr};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::net::{lookup_host, TcpStream};
use tokio::time::{timeout, timeout_at, Instant as TokioInstant};

const CONFIG_PATH: &str = "/kapi/sn/region-probe-config.json";
const CONFIG_FETCH_TIMEOUT: Duration = Duration::from_secs(8);
const CONFIG_MAX_BYTES: usize = 64 * 1024;
const SCHEMA_VERSION: u32 = 1;
const MAX_CONNECT_TIMEOUT_MS: u64 = 2_000;
const MAX_ROUND_TIMEOUT_MS: u64 = 5_000;
const MAX_CONCURRENCY: usize = 16;
const MAX_TOTAL_URLS: usize = 128;

#[derive(Debug, Deserialize)]
struct ProbeConfig {
    schema_version: u32,
    config_version: String,
    policy: ProbePolicy,
    regions: Vec<ProbeRegion>,
}

#[derive(Debug, Deserialize)]
struct ProbePolicy {
    samples_per_url: u8,
    connect_timeout_ms: u64,
    round_timeout_ms: u64,
    max_concurrency: usize,
    minimum_valid_urls: usize,
    confident_ratio: f64,
}

#[derive(Debug, Deserialize)]
struct ProbeRegion {
    region_id: String,
    #[serde(default)]
    priority: i32,
    probe_urls: Vec<ProbeUrl>,
}

#[derive(Debug, Deserialize)]
struct ProbeUrl {
    url: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct RegionMeasurement {
    pub region_id: String,
    pub priority: i32,
    pub score_ms: Option<u64>,
    pub valid_urls: usize,
    pub total_urls: usize,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum RegionConfidence {
    High,
    Low,
    None,
}

/// `region` is the one to register with; `None` leaves the choice to the SN.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct RegionProbeResult {
    pub config_version: Option<String>,
    pub region: Option<String>,
    pub confidence: RegionConfidence,
    pub regions: Vec<RegionMeasurement>,
}

impl RegionProbeResult {
    fn unavailable() -> Self {
        Self {
            config_version: None,
            region: None,
            confidence: RegionConfidence::None,
            regions: Vec::new(),
        }
    }
}

#[tauri::command]
pub async fn probe_sn_region(app_handle: AppHandle) -> Result<RegionProbeResult, String> {
    let endpoints = crate::config::get_service_endpoints(app_handle).map_err(|error| error.to_string())?;
    let Some(config) = fetch_config(&endpoints.sn_api_url).await? else {
        return Ok(RegionProbeResult::unavailable());
    };
    Ok(run_probe_round(&config).await)
}

fn config_url(sn_api_url: &str) -> Result<reqwest::Url, String> {
    let mut url = reqwest::Url::parse(sn_api_url.trim()).map_err(|error| format!("invalid SN URL: {error}"))?;
    if url.scheme() != "https" || url.host_str().is_none() {
        return Err("the region list is fetched from the SN over HTTPS".to_string());
    }
    url.set_path(CONFIG_PATH);
    url.set_query(None);
    url.set_fragment(None);
    Ok(url)
}

/// `None`: this SN publishes no regions.
async fn fetch_config(sn_api_url: &str) -> Result<Option<ProbeConfig>, String> {
    let client = crate::http_client::builder()
        .redirect(reqwest::redirect::Policy::none())
        .timeout(CONFIG_FETCH_TIMEOUT)
        .build()
        .map_err(|error| error.to_string())?;
    let response = client
        .get(config_url(sn_api_url)?)
        .header(reqwest::header::ACCEPT, "application/json")
        .send()
        .await
        .map_err(|error| format!("region list unavailable: {error}"))?;
    match response.status() {
        reqwest::StatusCode::NOT_FOUND => return Ok(None),
        status if !status.is_success() => return Err(format!("region list unavailable: HTTP {status}")),
        _ => {}
    }
    let body = response.bytes().await.map_err(|error| format!("region list unavailable: {error}"))?;
    if body.len() > CONFIG_MAX_BYTES {
        return Err("region list is too large".to_string());
    }
    parse_config(&body).map(Some)
}

fn is_region_id(value: &str) -> bool {
    !value.is_empty()
        && value.len() <= 64
        && value.split('-').all(|part| {
            !part.is_empty() && part.bytes().all(|byte| byte.is_ascii_lowercase() || byte.is_ascii_digit())
        })
}

fn parse_config(body: &[u8]) -> Result<ProbeConfig, String> {
    let config: ProbeConfig = serde_json::from_slice(body).map_err(|error| format!("invalid region list: {error}"))?;
    if config.schema_version != SCHEMA_VERSION {
        return Err(format!("unsupported region list version {}", config.schema_version));
    }
    if config.regions.is_empty() {
        return Err("the region list is empty".to_string());
    }
    for region in &config.regions {
        if !is_region_id(&region.region_id) {
            return Err(format!("invalid region id {:?}", region.region_id));
        }
        if region.probe_urls.iter().any(|probe| !probe.url.starts_with("https://")) {
            return Err(format!("region {} lists a URL that is not HTTPS", region.region_id));
        }
    }
    let policy = &config.policy;
    if policy.samples_per_url == 0
        || policy.connect_timeout_ms == 0
        || policy.round_timeout_ms == 0
        || policy.max_concurrency == 0
        || !policy.confident_ratio.is_finite()
        || policy.confident_ratio <= 0.0
        || policy.confident_ratio > 1.0
    {
        return Err("invalid region probe policy".to_string());
    }
    Ok(config)
}

#[derive(Clone)]
struct ProbeTarget {
    region_index: usize,
    url_index: usize,
    url: String,
}

/// Regions take turns, so a round cut short by its deadline has measured each of them.
fn build_probe_targets(config: &ProbeConfig) -> Vec<ProbeTarget> {
    let max_urls = config.regions.iter().map(|region| region.probe_urls.len()).max().unwrap_or_default();
    let mut targets = Vec::new();
    for url_index in 0..max_urls {
        for (region_index, region) in config.regions.iter().enumerate() {
            let Some(probe) = region.probe_urls.get(url_index) else {
                continue;
            };
            targets.push(ProbeTarget {
                region_index,
                url_index,
                url: probe.url.clone(),
            });
            if targets.len() == MAX_TOTAL_URLS {
                return targets;
            }
        }
    }
    targets
}

/// Only public IPv4 addresses: the list cannot make the client connect into its own network.
fn is_public_ipv4(ip: IpAddr) -> bool {
    let IpAddr::V4(ip) = ip else {
        return false;
    };
    let [a, b, c, _] = ip.octets();
    !(a == 0
        || a == 10
        || a == 127
        || (a == 100 && (64..=127).contains(&b))
        || (a == 169 && b == 254)
        || (a == 172 && (16..=31).contains(&b))
        || (a == 192 && b == 0 && c == 0)
        || (a == 192 && b == 0 && c == 2)
        || (a == 192 && b == 88 && c == 99)
        || (a == 192 && b == 168)
        || (a == 198 && (b == 18 || b == 19))
        || (a == 198 && b == 51 && c == 100)
        || (a == 203 && b == 0 && c == 113)
        || a >= 224)
}

async fn resolve_target(target: ProbeTarget) -> Option<(ProbeTarget, SocketAddr)> {
    let parsed = reqwest::Url::parse(&target.url).ok()?;
    let host = parsed.host_str()?.to_string();
    let port = parsed.port_or_known_default().unwrap_or(443);
    let address = lookup_host((host.as_str(), port))
        .await
        .ok()?
        .find(|address| is_public_ipv4(address.ip()))?;
    Some((target, address))
}

async fn measure(address: SocketAddr, connect_timeout: Duration) -> Option<u64> {
    let started = Instant::now();
    match timeout(connect_timeout, TcpStream::connect(address)).await {
        Ok(Ok(_stream)) => Some((started.elapsed().as_millis() as u64).max(1)),
        _ => None,
    }
}

async fn run_probe_round(config: &ProbeConfig) -> RegionProbeResult {
    let policy = &config.policy;
    let concurrency = policy.max_concurrency.clamp(1, MAX_CONCURRENCY);
    let connect_timeout = Duration::from_millis(policy.connect_timeout_ms.min(MAX_CONNECT_TIMEOUT_MS));
    let deadline = TokioInstant::now() + Duration::from_millis(policy.round_timeout_ms.min(MAX_ROUND_TIMEOUT_MS));
    let targets = build_probe_targets(config);
    let mut total_urls: HashMap<usize, usize> = HashMap::new();
    for target in &targets {
        *total_urls.entry(target.region_index).or_default() += 1;
    }

    let mut resolutions = stream::iter(targets).map(resolve_target).buffer_unordered(concurrency);
    let mut resolved = Vec::new();
    while let Ok(Some(result)) = timeout_at(deadline, resolutions.next()).await {
        resolved.extend(result);
    }
    drop(resolutions);

    let samples_per_url = usize::from(policy.samples_per_url.min(3));
    let mut samples = Vec::with_capacity(resolved.len() * samples_per_url);
    for sample_index in 0..samples_per_url {
        for (target, address) in &resolved {
            samples.push((sample_index, target.clone(), *address));
        }
    }
    samples.sort_by_key(|(sample_index, target, _)| (*sample_index, target.url_index, target.region_index));

    let mut measurements = stream::iter(samples)
        .map(|(_, target, address)| async move { (target, measure(address, connect_timeout).await) })
        .buffer_unordered(concurrency);
    let mut samples_by_url: HashMap<(usize, usize), Vec<u64>> = HashMap::new();
    while let Ok(Some((target, value))) = timeout_at(deadline, measurements.next()).await {
        if let Some(value) = value {
            samples_by_url.entry((target.region_index, target.url_index)).or_default().push(value);
        }
    }

    let regions = score_regions(config, &total_urls, &samples_by_url);
    let (region, confidence) = select_region(&regions, policy.minimum_valid_urls, policy.confident_ratio);
    log::info!(
        "[region] {:?} ({:?}) from {:?}",
        region,
        confidence,
        regions.iter().map(|item| (item.region_id.as_str(), item.score_ms)).collect::<Vec<_>>()
    );
    RegionProbeResult {
        config_version: Some(config.config_version.clone()),
        region,
        confidence,
        regions,
    }
}

/// A region scores the second fastest of its endpoints, so one endpoint that happens to be near
/// does not carry it.
fn score_regions(
    config: &ProbeConfig,
    total_urls: &HashMap<usize, usize>,
    samples_by_url: &HashMap<(usize, usize), Vec<u64>>,
) -> Vec<RegionMeasurement> {
    config
        .regions
        .iter()
        .enumerate()
        .map(|(region_index, region)| {
            let mut url_scores = samples_by_url
                .iter()
                .filter(|((sample_region, _), _)| *sample_region == region_index)
                .filter_map(|(_, samples)| samples.iter().copied().min())
                .collect::<Vec<_>>();
            url_scores.sort_unstable();
            RegionMeasurement {
                region_id: region.region_id.clone(),
                priority: region.priority,
                score_ms: match url_scores.len() {
                    0 => None,
                    1 => url_scores.first().copied(),
                    _ => url_scores.get(1).copied(),
                },
                valid_urls: url_scores.len(),
                total_urls: total_urls.get(&region_index).copied().unwrap_or_default(),
            }
        })
        .collect()
}

fn select_region(
    measurements: &[RegionMeasurement],
    minimum_valid_urls: usize,
    confident_ratio: f64,
) -> (Option<String>, RegionConfidence) {
    let mut ranked = measurements.iter().filter(|item| item.score_ms.is_some()).collect::<Vec<_>>();
    ranked.sort_by(|left, right| {
        left.score_ms
            .cmp(&right.score_ms)
            .then_with(|| right.priority.cmp(&left.priority))
            .then_with(|| left.region_id.cmp(&right.region_id))
    });
    let Some(best) = ranked.first() else {
        return (None, RegionConfidence::None);
    };
    let confident = ranked.get(1).is_some_and(|second| {
        best.valid_urls >= minimum_valid_urls
            && best.score_ms.unwrap_or(u64::MAX) as f64 / second.score_ms.unwrap_or(1).max(1) as f64 <= confident_ratio
    });
    (
        Some(best.region_id.clone()),
        if confident { RegionConfidence::High } else { RegionConfidence::Low },
    )
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::Ipv4Addr;

    const CONFIG: &str = r#"{
        "schema_version": 1,
        "config_version": "test-v1",
        "generated_at": "2026-08-02T12:00:00Z",
        "expires_at": "2036-08-02T12:00:00Z",
        "policy": {
            "probe_method": "tcp_connect", "samples_per_url": 2, "connect_timeout_ms": 1500,
            "round_timeout_ms": 3000, "max_concurrency": 8, "ip_family": "ipv4",
            "minimum_valid_urls": 2, "confident_ratio": 0.75, "cache_ttl_sec": 21600
        },
        "regions": [
            {"region_id": "jp", "priority": 100, "probe_urls": [
                {"id": "jp-0", "url": "https://0.jp.example/"}, {"id": "jp-1", "url": "https://1.jp.example/"},
                {"id": "jp-2", "url": "https://2.jp.example/", "provider": "aws"}]},
            {"region_id": "us-west", "priority": 99, "probe_urls": [
                {"id": "us-0", "url": "https://0.us.example/"}, {"id": "us-1", "url": "https://1.us.example/"},
                {"id": "us-2", "url": "https://2.us.example/"}]}
        ]
    }"#;

    #[test]
    fn reads_the_list_the_sn_publishes() {
        let config = parse_config(CONFIG.as_bytes()).unwrap();
        assert_eq!(config.config_version, "test-v1");
        assert_eq!(config.regions.len(), 2);
        assert_eq!(config.regions[1].region_id, "us-west");
    }

    #[test]
    fn rejects_lists_it_cannot_trust() {
        for broken in [
            CONFIG.replace("\"schema_version\": 1", "\"schema_version\": 2"),
            CONFIG.replace("\"us-west\"", "\"US West\""),
            CONFIG.replace("https://0.jp.example/", "http://0.jp.example/"),
            CONFIG.replace("\"confident_ratio\": 0.75", "\"confident_ratio\": 0"),
        ] {
            assert!(parse_config(broken.as_bytes()).is_err(), "{broken}");
        }
    }

    #[test]
    fn the_list_comes_from_the_sn_over_https() {
        assert_eq!(
            config_url("https://sn.buckyos.ai").unwrap().as_str(),
            "https://sn.buckyos.ai/kapi/sn/region-probe-config.json"
        );
        assert!(config_url("http://sn.buckyos.ai").is_err());
    }

    #[test]
    fn targets_take_turns_by_region() {
        let config = parse_config(CONFIG.as_bytes()).unwrap();
        let order = build_probe_targets(&config)
            .iter()
            .map(|target| (target.url_index, target.region_index))
            .collect::<Vec<_>>();
        assert_eq!(order, vec![(0, 0), (0, 1), (1, 0), (1, 1), (2, 0), (2, 1)]);
    }

    #[test]
    fn only_public_ipv4_addresses_are_measured() {
        assert!(!is_public_ipv4(IpAddr::V4(Ipv4Addr::LOCALHOST)));
        assert!(!is_public_ipv4(IpAddr::V4(Ipv4Addr::new(192, 168, 1, 2))));
        assert!(!is_public_ipv4(IpAddr::V4(Ipv4Addr::new(100, 64, 0, 1))));
        assert!(!is_public_ipv4("::1".parse().unwrap()));
        assert!(is_public_ipv4(IpAddr::V4(Ipv4Addr::new(8, 8, 8, 8))));
    }

    #[test]
    fn a_region_scores_its_second_fastest_endpoint() {
        let config = parse_config(CONFIG.as_bytes()).unwrap();
        let totals = HashMap::from([(0, 3), (1, 3)]);
        let samples = HashMap::from([
            ((0, 0), vec![8, 10]),
            ((0, 1), vec![18, 20]),
            ((0, 2), vec![28, 30]),
            ((1, 0), vec![25, 27]),
            ((1, 1), vec![35, 37]),
            ((1, 2), vec![45, 47]),
        ]);
        let regions = score_regions(&config, &totals, &samples);
        assert_eq!(regions[0].score_ms, Some(18));
        assert_eq!(regions[1].score_ms, Some(35));
        assert_eq!(select_region(&regions, 2, 0.75), (Some("jp".to_string()), RegionConfidence::High));
    }

    #[test]
    fn one_answering_endpoint_is_used_with_low_confidence() {
        let regions = vec![RegionMeasurement {
            region_id: "jp".to_string(),
            priority: 100,
            score_ms: Some(20),
            valid_urls: 1,
            total_urls: 2,
        }];
        assert_eq!(select_region(&regions, 2, 0.75), (Some("jp".to_string()), RegionConfidence::Low));
    }

    #[test]
    fn nothing_answering_leaves_the_choice_to_the_sn() {
        let regions = vec![RegionMeasurement {
            region_id: "jp".to_string(),
            priority: 100,
            score_ms: None,
            valid_urls: 0,
            total_urls: 2,
        }];
        assert_eq!(select_region(&regions, 2, 0.75), (None, RegionConfidence::None));
    }
}
