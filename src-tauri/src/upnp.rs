use reqwest::Url;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::io::Read;
use std::net::{Ipv4Addr, SocketAddr, UdpSocket};
use std::time::{Duration, Instant};

#[derive(Debug, serde::Serialize)]
pub struct RawRenderer {
    pub location: String,
    pub usn: String,
    pub server: String,
}

/// Fully resolved DLNA renderer, ready for use by the frontend.
#[derive(Debug, serde::Serialize)]
pub struct ResolvedRenderer {
    pub name: String,
    pub av_transport_control_url: String,
    pub rendering_control_url: String,
    pub supports_volume: bool,
}

const SSDP_ADDR: SocketAddr = SocketAddr::new(
    std::net::IpAddr::V4(Ipv4Addr::new(239, 255, 255, 250)),
    1900,
);

/// UDP over Wi-Fi drops packets, so the search is asked a second time.
const SEARCH_REPEAT_DELAY: Duration = Duration::from_millis(400);

const M_SEARCH_AV_TRANSPORT: &str = "M-SEARCH * HTTP/1.1\r\n\
     HOST: 239.255.255.250:1900\r\n\
     MAN: \"ssdp:discover\"\r\n\
     MX: 3\r\n\
     ST: urn:schemas-upnp-org:service:AVTransport:1\r\n\
     \r\n";

const M_SEARCH_RENDERER: &str = "M-SEARCH * HTTP/1.1\r\n\
     HOST: 239.255.255.250:1900\r\n\
     MAN: \"ssdp:discover\"\r\n\
     MX: 3\r\n\
     ST: urn:schemas-upnp-org:device:MediaRenderer:1\r\n\
     \r\n";

const MAX_DESCRIPTION_BYTES: u64 = 1024 * 1024;
const MAX_PARALLEL_FETCHES: usize = 8;

/// Discover UPnP MediaRenderers on the LAN via SSDP, then fetch and parse
/// each device description. Returns one fully-resolved renderer per device.
pub fn discover_and_resolve(timeout_ms: u64) -> Result<Vec<ResolvedRenderer>, String> {
    let raw = discover(SSDP_ADDR, Duration::from_millis(timeout_ms))?;

    // A renderer is on the local network, where a configured proxy can't reach it.
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(5))
        .no_proxy()
        .build()
        .map_err(|e| format!("Couldn't set up network client for device discovery: {e}"))?;

    Ok(resolve_devices(&raw, |location| {
        fetch_device_description(&client, location)
    }))
}

/// Resolves each device once, trying its next address only when one doesn't answer. Devices
/// are fetched side by side so one that is switched off doesn't hold up the rest.
fn resolve_devices(
    raw: &[RawRenderer],
    fetch: impl Fn(&str) -> Option<ResolvedRenderer> + Sync,
) -> Vec<ResolvedRenderer> {
    let mut seen_locations = HashSet::new();
    let mut locations_by_device: BTreeMap<&str, Vec<&str>> = BTreeMap::new();
    for r in raw {
        if seen_locations.insert(r.location.as_str()) {
            locations_by_device
                .entry(device_id(&r.usn))
                .or_default()
                .push(&r.location);
        }
    }

    let devices: Vec<Vec<&str>> = locations_by_device.into_values().collect();
    let mut results = Vec::new();
    for batch in devices.chunks(MAX_PARALLEL_FETCHES) {
        std::thread::scope(|scope| {
            let handles: Vec<_> = batch
                .iter()
                .map(|locations| {
                    scope.spawn(|| locations.iter().find_map(|location| fetch(location)))
                })
                .collect();
            results.extend(handles.into_iter().filter_map(|h| h.join().ok().flatten()));
        });
    }

    let mut seen_control_urls = HashSet::new();
    results.retain(|r| seen_control_urls.insert(r.av_transport_control_url.clone()));
    results.sort_by_cached_key(|r| (r.name.to_lowercase(), r.av_transport_control_url.clone()));
    results
}

/// The device part of a USN: `uuid:X::urn:...` names one service or type of device `uuid:X`.
fn device_id(usn: &str) -> &str {
    if usn.starts_with("uuid:") {
        usn.split("::").next().unwrap_or(usn)
    } else {
        usn
    }
}

fn fetch_device_description(
    client: &reqwest::blocking::Client,
    location: &str,
) -> Option<ResolvedRenderer> {
    let resp = client.get(location).send().ok()?;
    if !resp.status().is_success() {
        return None;
    }
    let mut body = Vec::new();
    resp.take(MAX_DESCRIPTION_BYTES)
        .read_to_end(&mut body)
        .ok()?;
    parse_device_description(location, &String::from_utf8_lossy(&body))
}

fn parse_device_description(location: &str, xml: &str) -> Option<ResolvedRenderer> {
    let base = resolve_base(location, xml)?;
    let av_transport_control_url = find_control_url(xml, "AVTransport", &base)?;
    let rendering_control_url = find_control_url(xml, "RenderingControl", &base);

    Some(ResolvedRenderer {
        name: xml_text(xml, "friendlyName")
            .filter(|name| !name.is_empty())
            .unwrap_or_else(|| location.to_string()),
        av_transport_control_url,
        supports_volume: rendering_control_url.is_some(),
        rendering_control_url: rendering_control_url.unwrap_or_default(),
    })
}

/// Extract text content of the first occurrence of a tag, with XML escapes decoded.
fn xml_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("<{tag}");
    let close = format!("</{tag}>");
    let start = xml.find(&open)?;
    let after_open = xml[start..].find('>')? + start + 1;
    let end = xml[after_open..].find(&close)? + after_open;
    Some(decode_xml_escapes(xml[after_open..end].trim()))
}

/// Decodes in one pass, so `&amp;lt;` stays the literal text `&lt;`. Unknown escapes are kept.
fn decode_xml_escapes(text: &str) -> String {
    let mut decoded = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(start) = rest.find('&') {
        decoded.push_str(&rest[..start]);
        rest = &rest[start..];
        let escape = rest
            .find(';')
            .and_then(|end| Some((decode_xml_escape(&rest[1..end])?, end + 1)));
        let (character, length) = escape.unwrap_or(('&', 1));
        decoded.push(character);
        rest = &rest[length..];
    }
    decoded.push_str(rest);
    decoded
}

fn decode_xml_escape(name: &str) -> Option<char> {
    match name {
        "amp" => Some('&'),
        "lt" => Some('<'),
        "gt" => Some('>'),
        "quot" => Some('"'),
        "apos" => Some('\''),
        _ => {
            let number = name.strip_prefix('#')?;
            let code = match number.strip_prefix('x') {
                Some(hex) => u32::from_str_radix(hex, 16).ok()?,
                None => number.parse().ok()?,
            };
            char::from_u32(code)
        }
    }
}

/// Find the controlURL for a given serviceType, resolved to an absolute URL.
fn find_control_url(xml: &str, service_type: &str, base: &Url) -> Option<String> {
    // Find each <service> block and look for one whose <serviceType> contains service_type.
    let mut search = xml;
    while let Some(svc_start) = search.find("<service>") {
        let rest = &search[svc_start..];
        let svc_end = rest.find("</service>").unwrap_or(rest.len());
        let svc_block = &rest[..svc_end];

        let stype = xml_text(svc_block, "serviceType").unwrap_or_default();
        if stype.contains(service_type) {
            if let Some(ctrl) = xml_text(svc_block, "controlURL").filter(|url| !url.is_empty()) {
                return base.join(&ctrl).ok().map(String::from);
            }
        }

        search = &search[svc_start + "<service>".len()..];
    }
    None
}

/// The URL relative control URLs resolve against: <URLBase> if present, else the
/// address the description came from.
fn resolve_base(location: &str, xml: &str) -> Option<Url> {
    let location = Url::parse(location).ok()?;
    let declared = xml_text(xml, "URLBase").and_then(|base| location.join(&base).ok());
    Some(declared.unwrap_or(location))
}

/// SSDP M-SEARCH: returns raw responses (one per service type advertisement).
fn discover(target: SocketAddr, timeout: Duration) -> Result<Vec<RawRenderer>, String> {
    let socket = UdpSocket::bind("0.0.0.0:0")
        .map_err(|e| format!("Couldn't open a network socket for device discovery: {e}"))?;
    socket
        .set_read_timeout(Some(Duration::from_millis(500)))
        .map_err(|e| format!("Couldn't configure device discovery socket: {e}"))?;

    // If both search requests fail to send (e.g. blocked by firewall or
    // missing local-network permission), there's no point listening — every
    // response would be silently missing and look like "no devices found."
    let sent_av_transport = socket.send_to(M_SEARCH_AV_TRANSPORT.as_bytes(), target);
    let sent_renderer = socket.send_to(M_SEARCH_RENDERER.as_bytes(), target);
    if let (Err(e), Err(_)) = (&sent_av_transport, &sent_renderer) {
        return Err(format!(
            "Couldn't send device discovery request. Check your firewall or local network permissions: {e}"
        ));
    }

    let started = Instant::now();
    let mut has_repeated_search = false;
    let mut seen: HashMap<(String, String), RawRenderer> = HashMap::new();
    let mut buf = [0u8; 4096];

    loop {
        if started.elapsed() >= timeout {
            break;
        }
        if !has_repeated_search && started.elapsed() >= SEARCH_REPEAT_DELAY {
            has_repeated_search = true;
            // The first round went out, so a failed repeat only loses the second chance.
            let _ = socket.send_to(M_SEARCH_AV_TRANSPORT.as_bytes(), target);
            let _ = socket.send_to(M_SEARCH_RENDERER.as_bytes(), target);
        }
        match socket.recv_from(&mut buf) {
            Ok((n, _)) => {
                if let Some(r) = parse_response(&String::from_utf8_lossy(&buf[..n])) {
                    seen.entry((r.usn.clone(), r.location.clone())).or_insert(r);
                }
            }
            Err(ref e)
                if e.kind() == std::io::ErrorKind::WouldBlock
                    || e.kind() == std::io::ErrorKind::TimedOut =>
            {
                continue;
            }
            Err(_) => break,
        }
    }

    Ok(seen.into_values().collect())
}

fn parse_response(text: &str) -> Option<RawRenderer> {
    let first_line = text.lines().next()?;
    if !first_line.contains("200") {
        return None;
    }

    let mut location = String::new();
    let mut usn = String::new();
    let mut server = String::new();

    for line in text.lines() {
        let Some(colon) = line.find(':') else {
            continue;
        };
        let key = line[..colon].trim().to_lowercase();
        let val = line[colon + 1..].trim();
        match key.as_str() {
            "location" => location = val.to_string(),
            "usn" => usn = val.to_string(),
            "server" => server = val.to_string(),
            _ => {}
        }
    }

    if location.is_empty() {
        return None;
    }

    Some(RawRenderer {
        location: location.clone(),
        usn: if usn.is_empty() { location } else { usn },
        server,
    })
}

#[tauri::command]
pub async fn discover_upnp_renderers(timeout_ms: u64) -> Result<Vec<ResolvedRenderer>, String> {
    // Run blocking SSDP discovery + HTTP description fetches on a thread.
    tokio::task::spawn_blocking(move || discover_and_resolve(timeout_ms))
        .await
        .map_err(|e| e.to_string())?
}

static SOAP_CLIENT: std::sync::OnceLock<reqwest::blocking::Client> = std::sync::OnceLock::new();

fn soap_client() -> &'static reqwest::blocking::Client {
    SOAP_CLIENT.get_or_init(|| {
        reqwest::blocking::Client::builder()
            .timeout(std::time::Duration::from_secs(10))
            .no_proxy()
            .build()
            .expect("reqwest SOAP client init failed")
    })
}

// Pulls the text of the first `<tag>...</tag>` out of an XML document, ignoring any
// namespace prefix on the tag. Deliberately minimal: it only has to read the two
// fields of a UPnP SOAP fault, which are plain text with no nesting.
fn xml_first_tag_text(xml: &str, tag: &str) -> Option<String> {
    let open = format!("{tag}>");
    let start = xml.find(&open)? + open.len();
    let rest = &xml[start..];
    let end = rest.find("</")?;
    let value = rest[..end].trim();
    if value.is_empty() {
        None
    } else {
        Some(value.to_string())
    }
}

#[tauri::command]
pub async fn upnp_soap(url: String, soap_action: String, body: String) -> Result<String, String> {
    // CORS blocks native WebView fetch() for LAN UPnP devices; proxy through Rust.
    tokio::task::spawn_blocking(move || {
        let resp = soap_client()
            .post(&url)
            .header("Content-Type", "text/xml; charset=utf-8")
            .header("SOAPAction", &soap_action)
            .body(body)
            .send()
            .map_err(|e| e.to_string())?;
        let status = resp.status();
        let text = resp.text().map_err(|e| e.to_string())?;
        // UPnP signals every action failure as HTTP 500 with a SOAP fault body. Returning
        // Ok here would make an unsupported action look like a successful one, so the
        // caller's fallback path could never run. Surface the fault as an Err instead.
        if status.as_u16() == 500 {
            let code = xml_first_tag_text(&text, "errorCode");
            let desc = xml_first_tag_text(&text, "errorDescription");
            return Err(match (code, desc) {
                (Some(c), Some(d)) => format!("UPnP error {c}: {d}"),
                (Some(c), None) => format!("UPnP error {c}"),
                (None, Some(d)) => format!("UPnP error: {d}"),
                (None, None) => "UPnP SOAP fault (HTTP 500)".to_string(),
            });
        }
        if !status.is_success() {
            return Err(format!("SOAP failed: {status}"));
        }
        Ok(text)
    })
    .await
    .map_err(|e| e.to_string())?
}

#[cfg(test)]
mod tests {
    use super::*;

    fn url(text: &str) -> Url {
        Url::parse(text).expect("test URL should parse")
    }

    // ── xml_text ──────────────────────────────────────────────────────────────

    #[test]
    fn xml_text_returns_trimmed_content_of_first_matching_tag() {
        let xml = "<root><friendlyName>  Living Room Speaker \n</friendlyName></root>";
        assert_eq!(
            xml_text(xml, "friendlyName"),
            Some("Living Room Speaker".to_string())
        );
    }

    #[test]
    fn xml_text_reads_past_attributes_on_the_open_tag() {
        let xml = r#"<friendlyName xml:lang="en">Kitchen</friendlyName>"#;
        assert_eq!(xml_text(xml, "friendlyName"), Some("Kitchen".to_string()));
    }

    #[test]
    fn xml_text_returns_none_when_the_tag_is_absent() {
        let xml = "<root><otherTag>value</otherTag></root>";
        assert_eq!(xml_text(xml, "friendlyName"), None);
    }

    #[test]
    fn xml_text_returns_none_when_the_tag_is_never_closed() {
        let xml = "<root><friendlyName>Kitchen</root>";
        assert_eq!(xml_text(xml, "friendlyName"), None);
    }

    #[test]
    fn xml_text_returns_empty_string_for_an_empty_element() {
        let xml = "<friendlyName></friendlyName>";
        assert_eq!(xml_text(xml, "friendlyName"), Some(String::new()));
    }

    #[test]
    fn xml_text_takes_the_first_occurrence_when_a_tag_repeats() {
        let xml = "<serviceType>first</serviceType><serviceType>second</serviceType>";
        assert_eq!(xml_text(xml, "serviceType"), Some("first".to_string()));
    }

    #[test]
    fn xml_text_decodes_escapes_in_a_device_name() {
        let xml =
            "<friendlyName>Tom &amp; Bob&apos;s &#84;V &#x266B; &amp;lt; &bogus; &</friendlyName>";
        assert_eq!(
            xml_text(xml, "friendlyName"),
            Some("Tom & Bob's TV \u{266B} &lt; &bogus; &".to_string())
        );
    }

    // ── find_control_url ──────────────────────────────────────────────────────

    fn device_xml(service_type: &str, control_url: &str) -> String {
        format!(
            "<root><device><serviceList><service>\
             <serviceType>{service_type}</serviceType>\
             <controlURL>{control_url}</controlURL>\
             </service></serviceList></device></root>"
        )
    }

    #[test]
    fn find_control_url_returns_an_absolute_control_url_unchanged() {
        let xml = device_xml(
            "urn:schemas-upnp-org:service:AVTransport:1",
            "http://10.0.0.5:8080/ctrl/AVT",
        );
        assert_eq!(
            find_control_url(&xml, "AVTransport", &url("http://10.0.0.5:1400")),
            Some("http://10.0.0.5:8080/ctrl/AVT".to_string())
        );
    }

    #[test]
    fn find_control_url_joins_a_root_relative_path_to_the_base_without_doubling_the_slash() {
        let xml = device_xml(
            "urn:schemas-upnp-org:service:AVTransport:1",
            "/MediaRenderer/AVTransport/Control",
        );
        assert_eq!(
            find_control_url(&xml, "AVTransport", &url("http://10.0.0.5:1400")),
            Some("http://10.0.0.5:1400/MediaRenderer/AVTransport/Control".to_string())
        );
    }

    #[test]
    fn find_control_url_inserts_a_slash_for_a_path_relative_control_url() {
        let xml = device_xml(
            "urn:schemas-upnp-org:service:AVTransport:1",
            "AVTransport/Control",
        );
        assert_eq!(
            find_control_url(&xml, "AVTransport", &url("http://10.0.0.5:1400")),
            Some("http://10.0.0.5:1400/AVTransport/Control".to_string())
        );
    }

    #[test]
    fn find_control_url_returns_none_when_no_service_matches_the_requested_type() {
        let xml = device_xml(
            "urn:schemas-upnp-org:service:ConnectionManager:1",
            "/cm/control",
        );
        assert_eq!(
            find_control_url(&xml, "AVTransport", &url("http://host")),
            None
        );
    }

    #[test]
    fn find_control_url_returns_none_when_the_document_has_no_services_at_all() {
        assert_eq!(
            find_control_url("<root><device/></root>", "AVTransport", &url("http://host")),
            None
        );
    }

    #[test]
    fn find_control_url_skips_non_matching_services_to_reach_a_later_match() {
        let xml = "<root><serviceList>\
             <service><serviceType>urn:schemas-upnp-org:service:ConnectionManager:1</serviceType>\
             <controlURL>/cm</controlURL></service>\
             <service><serviceType>urn:schemas-upnp-org:service:RenderingControl:1</serviceType>\
             <controlURL>/rc</controlURL></service>\
             <service><serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>\
             <controlURL>/avt</controlURL></service>\
             </serviceList></root>";
        assert_eq!(
            find_control_url(xml, "AVTransport", &url("http://host")),
            Some("http://host/avt".to_string())
        );
        assert_eq!(
            find_control_url(xml, "RenderingControl", &url("http://host")),
            Some("http://host/rc".to_string())
        );
    }

    #[test]
    fn find_control_url_returns_none_when_the_matching_service_has_no_control_url() {
        let xml = "<root><service>\
             <serviceType>urn:schemas-upnp-org:service:AVTransport:1</serviceType>\
             </service></root>";
        assert_eq!(
            find_control_url(xml, "AVTransport", &url("http://host")),
            None
        );
    }

    // ── resolve_base ──────────────────────────────────────────────────────────

    #[test]
    fn resolve_base_prefers_url_base() {
        let xml = "<root><URLBase>http://10.0.0.5:1400/</URLBase></root>";
        assert_eq!(
            resolve_base("http://10.0.0.9:2869/desc.xml", xml),
            Some(url("http://10.0.0.5:1400/"))
        );
    }

    #[test]
    fn resolve_base_uses_the_location_when_url_base_is_missing_or_empty() {
        let location = "http://10.0.0.5:1400/xml/device_description.xml";
        assert_eq!(resolve_base(location, "<root/>"), Some(url(location)));
        assert_eq!(
            resolve_base(location, "<URLBase></URLBase>"),
            Some(url(location))
        );
    }

    #[test]
    fn resolve_base_rejects_a_location_that_is_not_a_url() {
        assert_eq!(resolve_base("10.0.0.5:1400/desc.xml", "<root/>"), None);
    }

    // ── parse_device_description ──────────────────────────────────────────────

    #[test]
    fn a_relative_control_url_resolves_against_the_folder_of_the_description() {
        let xml = device_xml(
            "urn:schemas-upnp-org:service:AVTransport:1",
            "AVTransport/Control?a=1&amp;b=2",
        );
        let renderer = parse_device_description("http://10.0.0.5:1400/dev/7/desc.xml", &xml)
            .expect("a device with AVTransport is a renderer");
        assert_eq!(
            renderer.av_transport_control_url,
            "http://10.0.0.5:1400/dev/7/AVTransport/Control?a=1&b=2"
        );
        assert!(!renderer.supports_volume);
    }

    #[test]
    fn a_device_with_a_blank_name_is_listed_by_its_address() {
        let xml = format!(
            "<friendlyName> </friendlyName>{}",
            device_xml("urn:schemas-upnp-org:service:AVTransport:1", "/av")
        );
        let renderer = parse_device_description("http://10.0.0.5/desc.xml", &xml)
            .expect("a device with AVTransport is a renderer");
        assert_eq!(renderer.name, "http://10.0.0.5/desc.xml");
    }

    // ── resolve_devices ───────────────────────────────────────────────────────

    fn advertisement(usn: &str, location: &str) -> RawRenderer {
        RawRenderer {
            location: location.to_string(),
            usn: usn.to_string(),
            server: String::new(),
        }
    }

    fn renderer(name: &str, control_url: &str) -> ResolvedRenderer {
        ResolvedRenderer {
            name: name.to_string(),
            av_transport_control_url: control_url.to_string(),
            rendering_control_url: String::new(),
            supports_volume: false,
        }
    }

    fn names(renderers: &[ResolvedRenderer]) -> Vec<&str> {
        renderers.iter().map(|r| r.name.as_str()).collect()
    }

    #[test]
    fn a_device_answering_on_two_addresses_is_listed_once() {
        let raw = [
            advertisement("uuid:tv::urn:service:AVTransport:1", "http://10.0.0.5/d"),
            advertisement("uuid:tv::urn:device:MediaRenderer:1", "http://10.1.0.5/d"),
        ];
        let found = resolve_devices(&raw, |location| Some(renderer("TV", location)));
        assert_eq!(names(&found), ["TV"]);
    }

    #[test]
    fn a_device_whose_first_address_is_dead_is_reached_on_the_next() {
        let raw = [
            advertisement("uuid:tv::urn:service:AVTransport:1", "http://dead/d"),
            advertisement("uuid:tv::urn:device:MediaRenderer:1", "http://10.1.0.5/d"),
        ];
        let found = resolve_devices(&raw, |location| {
            (location != "http://dead/d").then(|| renderer("TV", location))
        });
        assert_eq!(names(&found), ["TV"]);
    }

    #[test]
    fn devices_are_listed_by_name_whatever_order_they_answered_in() {
        let raw = [
            advertisement("uuid:1", "http://h/kitchen"),
            advertisement("uuid:2", "http://h/Bedroom"),
            advertisement("uuid:3", "http://h/attic"),
        ];
        let found = resolve_devices(&raw, |location| {
            Some(renderer(location.trim_start_matches("http://h/"), location))
        });
        assert_eq!(names(&found), ["attic", "Bedroom", "kitchen"]);
    }

    #[test]
    fn devices_are_fetched_side_by_side() {
        let raw = [
            advertisement("uuid:1", "http://h/1"),
            advertisement("uuid:2", "http://h/2"),
        ];
        let in_flight = std::sync::atomic::AtomicUsize::new(0);
        let found = resolve_devices(&raw, |location| {
            in_flight.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            let started = Instant::now();
            while in_flight.load(std::sync::atomic::Ordering::SeqCst) < 2 {
                if started.elapsed() > Duration::from_secs(2) {
                    return None;
                }
                std::thread::yield_now();
            }
            Some(renderer(location, location))
        });
        assert_eq!(found.len(), 2);
    }

    // ── discover ──────────────────────────────────────────────────────────────

    #[test]
    fn discover_finds_a_device_that_missed_the_first_search() {
        let device = UdpSocket::bind("127.0.0.1:0").expect("loopback socket should bind");
        device
            .set_read_timeout(Some(Duration::from_secs(5)))
            .expect("read timeout should be accepted");
        let address = device.local_addr().expect("bound socket has an address");
        let responder = std::thread::spawn(move || {
            let mut buf = [0u8; 1024];
            for _ in 0..2 {
                device.recv_from(&mut buf).expect("first search arrives");
            }
            let (_, sender) = device.recv_from(&mut buf).expect("search is repeated");
            // A server name in Latin-1 must not discard the answer.
            let answer = b"HTTP/1.1 200 OK\r\nSERVER: K\xfcche\r\nLOCATION: http://h/d.xml\r\nUSN: uuid:x\r\n\r\n";
            device.send_to(answer, sender).expect("answer is sent");
        });

        let found = discover(address, Duration::from_millis(1200)).expect("search should run");

        responder.join().expect("responder saw both searches");
        assert_eq!(found.len(), 1);
        assert_eq!(found[0].location, "http://h/d.xml");
    }

    // ── parse_response ────────────────────────────────────────────────────────

    const OK_RESPONSE: &str = "HTTP/1.1 200 OK\r\n\
         CACHE-CONTROL: max-age=1800\r\n\
         LOCATION: http://10.0.0.5:1400/xml/device_description.xml\r\n\
         SERVER: Linux UPnP/1.0 Sonos/70.1\r\n\
         USN: uuid:RINCON_ABC::urn:schemas-upnp-org:device:MediaRenderer:1\r\n\
         \r\n";

    #[test]
    fn parse_response_extracts_location_usn_and_server_from_a_200_advertisement() {
        let r = parse_response(OK_RESPONSE).expect("well-formed 200 response should parse");
        assert_eq!(
            r.location,
            "http://10.0.0.5:1400/xml/device_description.xml"
        );
        assert_eq!(
            r.usn,
            "uuid:RINCON_ABC::urn:schemas-upnp-org:device:MediaRenderer:1"
        );
        assert_eq!(r.server, "Linux UPnP/1.0 Sonos/70.1");
    }

    #[test]
    fn parse_response_matches_header_names_case_insensitively() {
        let text =
            "HTTP/1.1 200 OK\r\nlocation: http://h/d.xml\r\nUsn: uuid:x\r\nsErVeR: box\r\n\r\n";
        let r = parse_response(text).expect("lowercase headers should still parse");
        assert_eq!(r.location, "http://h/d.xml");
        assert_eq!(r.usn, "uuid:x");
        assert_eq!(r.server, "box");
    }

    #[test]
    fn parse_response_rejects_a_status_line_that_is_not_200() {
        let text = "HTTP/1.1 404 Not Found\r\nLOCATION: http://h/d.xml\r\n\r\n";
        assert!(parse_response(text).is_none());
    }

    #[test]
    fn parse_response_rejects_a_notify_advertisement_with_no_status_code() {
        let text = "NOTIFY * HTTP/1.1\r\nLOCATION: http://h/d.xml\r\nNTS: ssdp:alive\r\n\r\n";
        assert!(parse_response(text).is_none());
    }

    #[test]
    fn parse_response_rejects_a_200_response_with_no_location_header() {
        let text = "HTTP/1.1 200 OK\r\nUSN: uuid:x\r\nSERVER: box\r\n\r\n";
        assert!(parse_response(text).is_none());
    }

    #[test]
    fn parse_response_rejects_empty_input() {
        assert!(parse_response("").is_none());
    }

    #[test]
    fn parse_response_falls_back_to_location_as_the_dedup_key_when_usn_is_missing() {
        let text = "HTTP/1.1 200 OK\r\nLOCATION: http://h/d.xml\r\n\r\n";
        let r = parse_response(text).expect("location alone is enough to parse");
        assert_eq!(r.usn, "http://h/d.xml");
        assert_eq!(r.server, "");
    }

    #[test]
    fn parse_response_ignores_garbage_lines_that_carry_no_colon() {
        let text = "HTTP/1.1 200 OK\r\nEXT\r\nLOCATION: http://h/d.xml\r\n\r\n";
        let r = parse_response(text).expect("a valueless EXT line must not abort parsing");
        assert_eq!(r.location, "http://h/d.xml");
    }

    // ── xml_first_tag_text ────────────────────────────────────────────────────

    #[test]
    fn xml_first_tag_text_extracts_a_soap_fault_field() {
        let xml = "<s:Fault><detail><UPnPError>\
             <errorCode>701</errorCode>\
             <errorDescription>Transition not available</errorDescription>\
             </UPnPError></detail></s:Fault>";
        assert_eq!(
            xml_first_tag_text(xml, "errorCode"),
            Some("701".to_string())
        );
        assert_eq!(
            xml_first_tag_text(xml, "errorDescription"),
            Some("Transition not available".to_string())
        );
    }

    #[test]
    fn xml_first_tag_text_matches_a_tag_that_carries_a_namespace_prefix() {
        let xml = "<u:errorCode>718</u:errorCode>";
        assert_eq!(
            xml_first_tag_text(xml, "errorCode"),
            Some("718".to_string())
        );
    }

    #[test]
    fn xml_first_tag_text_trims_surrounding_whitespace() {
        let xml = "<errorDescription>\n   Invalid Action  \n</errorDescription>";
        assert_eq!(
            xml_first_tag_text(xml, "errorDescription"),
            Some("Invalid Action".to_string())
        );
    }

    #[test]
    fn xml_first_tag_text_returns_none_when_the_tag_is_absent() {
        assert_eq!(xml_first_tag_text("<s:Fault/>", "errorCode"), None);
        assert_eq!(xml_first_tag_text("", "errorCode"), None);
    }

    #[test]
    fn xml_first_tag_text_returns_none_for_an_empty_or_whitespace_only_value() {
        assert_eq!(
            xml_first_tag_text("<errorCode></errorCode>", "errorCode"),
            None
        );
        assert_eq!(
            xml_first_tag_text("<errorCode>   </errorCode>", "errorCode"),
            None
        );
    }

    #[test]
    fn xml_first_tag_text_returns_none_when_the_element_is_never_closed() {
        assert_eq!(xml_first_tag_text("<errorCode>701", "errorCode"), None);
    }

    #[test]
    fn xml_first_tag_text_takes_the_first_occurrence_when_a_tag_repeats() {
        let xml = "<errorCode>701</errorCode><errorCode>402</errorCode>";
        assert_eq!(
            xml_first_tag_text(xml, "errorCode"),
            Some("701".to_string())
        );
    }
}
