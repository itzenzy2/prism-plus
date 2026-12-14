//! reqwest client construction (one client per worker, shared rustls configuration).

use std::sync::Arc;
use std::time::Duration;

use reqwest::redirect::Policy;

use crate::error::EngineError;
use crate::request::{HttpPreference, ProxyConfig};

/// Maximum redirects followed.
pub(crate) const MAX_REDIRECTS: usize = 10;

/// Builds the base rustls configuration: aws-lc-rs provider + the OS trust store
/// (rustls-platform-verifier). Cloning it shares the TLS session cache, so workers of the same
/// download resume TLS sessions instead of doing full handshakes.
pub(crate) fn base_tls_config() -> Result<rustls::ClientConfig, String> {
    use rustls_platform_verifier::BuilderVerifierExt;
    let provider = Arc::new(rustls::crypto::aws_lc_rs::default_provider());
    rustls::ClientConfig::builder_with_provider(provider)
        .with_safe_default_protocol_versions()
        .map_err(|e| e.to_string())?
        .with_platform_verifier()
        .map_err(|e| e.to_string())
        .map(|b| b.with_no_client_auth())
}

/// Everything needed to build a client for a download.
#[derive(Clone)]
pub(crate) struct ClientSpec {
    pub proxy: ProxyConfig,
    pub http: HttpPreference,
    pub connect_timeout: Duration,
    pub read_timeout: Duration,
    pub user_agent: String,
    pub tls: rustls::ClientConfig,
    /// Idle connections kept per host (1 for a segment worker's dedicated client).
    pub pool_max_idle: usize,
    pub cookies: Arc<SessionCookies>,
    pub job: std::sync::Weak<crate::job::JobShared>,
}

// A fresh jar per transfer, shared by its workers. Browser cookies have no domain
// or path metadata, so only send them to the exact origin that supplied them.
#[derive(Default)]
pub(crate) struct SessionCookies {
    jar: reqwest::cookie::Jar,
    origin: std::sync::RwLock<Option<url::Origin>>,
    captured: std::sync::Mutex<Vec<(String, String)>>,
}

impl SessionCookies {
    pub fn new(url: &url::Url, cookies: Option<&str>) -> Self {
        let captured = cookies
            .unwrap_or_default()
            .split(';')
            .filter_map(|s| s.trim().split_once('='))
            .map(|(k, v)| (k.trim().to_owned(), v.trim().to_owned()))
            .filter(|(k, _)| !k.is_empty())
            .collect();
        Self {
            origin: std::sync::RwLock::new(Some(url.origin())),
            captured: std::sync::Mutex::new(captured),
            ..Default::default()
        }
    }

    pub(crate) fn set_origin(&self, origin: url::Origin) {
        let mut guard = self.origin.write().unwrap_or_else(|e| e.into_inner());
        if guard.as_ref() != Some(&origin) {
            self.captured
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .clear();
            *guard = Some(origin);
        }
    }
}

fn deleted_cookie_name(raw: &str) -> Option<&str> {
    let mut parts = raw.split(';');
    let (name, value) = parts.next()?.split_once('=')?;
    let name = name.trim();
    if name.is_empty() {
        return None;
    }
    if value.trim().is_empty() {
        return Some(name);
    }
    for attr in parts {
        let Some((k, v)) = attr.split_once('=') else {
            continue;
        };
        let k = k.trim();
        let v = v.trim();
        if k.eq_ignore_ascii_case("max-age") && v.parse::<i64>().is_ok_and(|secs| secs <= 0) {
            return Some(name);
        }
        if k.eq_ignore_ascii_case("expires")
            && (v.contains("1970")
                || chrono::DateTime::parse_from_rfc2822(v)
                    .is_ok_and(|dt| dt <= chrono::Utc::now()))
        {
            return Some(name);
        }
    }
    None
}

impl reqwest::cookie::CookieStore for SessionCookies {
    fn set_cookies(
        &self,
        headers: &mut dyn Iterator<Item = &reqwest::header::HeaderValue>,
        url: &url::Url,
    ) {
        let collected: Vec<&reqwest::header::HeaderValue> = headers.collect();
        if collected.is_empty() {
            return;
        }
        self.jar.set_cookies(&mut collected.iter().copied(), url);
        let same = self
            .origin
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            == Some(&url.origin());
        if same {
            let deleted: Vec<&str> = collected
                .iter()
                .filter_map(|h| h.to_str().ok())
                .filter_map(deleted_cookie_name)
                .collect();
            if !deleted.is_empty() {
                self.captured
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .retain(|(k, _)| !deleted.contains(&k.as_str()));
            }
        }
    }

    fn cookies(&self, url: &url::Url) -> Option<reqwest::header::HeaderValue> {
        let learned = self.jar.cookies(url);
        let same = self
            .origin
            .read()
            .unwrap_or_else(|e| e.into_inner())
            .as_ref()
            == Some(&url.origin());
        if !same {
            return learned;
        }
        let learned_raw = learned.as_ref().and_then(|h| h.to_str().ok());
        let learned_names: Vec<&str> = learned_raw
            .map(|raw| {
                raw.split(';')
                    .filter_map(|p| p.trim().split_once('=').map(|(k, _)| k.trim()))
                    .filter(|k| !k.is_empty())
                    .collect()
            })
            .unwrap_or_default();
        let mut parts: Vec<_> = self
            .captured
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .iter()
            .filter(|(k, _)| !learned_names.contains(&k.as_str()))
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        if let Some(raw) = learned_raw {
            parts.push(raw.to_owned());
        }
        if parts.is_empty() {
            return None;
        }
        let mut header = reqwest::header::HeaderValue::from_str(&parts.join("; ")).ok()?;
        header.set_sensitive(true);
        Some(header)
    }
}

fn proxy_url(
    url: &str,
    username: &Option<String>,
    password: &Option<String>,
    socks: bool,
) -> Result<String, EngineError> {
    let invalid = |m: String| EngineError::InvalidUrl {
        message: format!("proxy: {m}"),
    };
    let with_scheme = if url.contains("://") {
        url.to_string()
    } else if socks {
        format!("socks5h://{url}")
    } else {
        format!("http://{url}")
    };
    let mut u = url::Url::parse(&with_scheme).map_err(|e| invalid(e.to_string()))?;
    // socks5:// would resolve DNS locally; socks5h:// lets the proxy resolve (no DNS leaks).
    if socks && u.scheme() == "socks5" {
        u = url::Url::parse(&with_scheme.replacen("socks5://", "socks5h://", 1))
            .map_err(|e| invalid(e.to_string()))?;
    }
    if let Some(user) = username {
        u.set_username(user)
            .map_err(|_| invalid("cannot set user name".into()))?;
        u.set_password(password.as_deref())
            .map_err(|_| invalid("cannot set password".into()))?;
    }
    Ok(u.to_string())
}

/// Builds a dedicated client. HTTP/1.1-only clients open exactly one connection per
/// concurrent request, which — with one client per worker — means one socket per worker,
/// reused across that worker's sequential range requests.
pub(crate) fn build_client(spec: &ClientSpec) -> Result<reqwest::Client, EngineError> {
    let mut tls = spec.tls.clone();
    tls.alpn_protocols = match spec.http {
        HttpPreference::Http1Only => vec![b"http/1.1".to_vec()],
        _ => vec![b"h2".to_vec(), b"http/1.1".to_vec()],
    };
    let job = spec.job.clone();
    let mut b = reqwest::Client::builder()
        .cookie_provider(spec.cookies.clone())
        .tls_backend_preconfigured(tls)
        .connect_timeout(spec.connect_timeout)
        .read_timeout(spec.read_timeout)
        .pool_max_idle_per_host(spec.pool_max_idle.max(1))
        .pool_idle_timeout(Duration::from_secs(90))
        .tcp_nodelay(true)
        .tcp_keepalive(Duration::from_secs(30))
        .redirect(Policy::custom(move |attempt| {
            if let Some(job) = job.upgrade() {
                let from = attempt
                    .previous()
                    .last()
                    .and_then(|u| u.host_str())
                    .unwrap_or("-");
                job.push_http_log(format!(
                    "{} {from} -> {}",
                    attempt.status().as_u16(),
                    attempt.url().host_str().unwrap_or("-")
                ));
            }
            Policy::limited(MAX_REDIRECTS).redirect(attempt)
        }))
        .referer(false)
        .user_agent(spec.user_agent.clone());
    b = match spec.http {
        HttpPreference::Http1Only => b.http1_only(),
        // Enable adaptive BDP flow-control windows (matches browsers on high-latency links
        // instead of hyper's static window) and 64 KiB frames to cut H2 framing overhead.
        HttpPreference::Auto => b
            .http2_adaptive_window(true)
            .http2_max_frame_size(Some(64 * 1024)),
        HttpPreference::Http3Experimental => {
            #[cfg(feature = "http3")]
            {
                b.http3_prior_knowledge()
            }
            #[cfg(not(feature = "http3"))]
            {
                b.http2_adaptive_window(true)
                    .http2_max_frame_size(Some(64 * 1024))
            }
        }
    };
    b = match &spec.proxy {
        ProxyConfig::None => b.no_proxy(),
        ProxyConfig::System => b,
        ProxyConfig::Http {
            url,
            username,
            password,
        } => {
            let p = reqwest::Proxy::all(proxy_url(url, &None, &None, false)?).map_err(|e| {
                EngineError::InvalidUrl {
                    message: format!("proxy: {e}"),
                }
            })?;
            let p = match username {
                Some(u) => p.basic_auth(u, password.as_deref().unwrap_or("")),
                None => p,
            };
            b.proxy(p)
        }
        ProxyConfig::Socks5 {
            url,
            username,
            password,
        } => b.proxy(
            reqwest::Proxy::all(proxy_url(url, username, password, true)?).map_err(|e| {
                EngineError::InvalidUrl {
                    message: format!("proxy: {e}"),
                }
            })?,
        ),
    };
    b.build()
        .map_err(|e| EngineError::network(format!("cannot create HTTP client: {e}")))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn cookie_rotation_and_origin_scope() {
        use reqwest::cookie::CookieStore;
        let u = url::Url::parse("https://example.org/a").unwrap();
        let jar = SessionCookies::new(&u, Some("id=old; kept=yes"));
        let h = reqwest::header::HeaderValue::from_static("id=new; Path=/; Secure");
        jar.set_cookies(&mut std::iter::once(&h), &u);
        assert_eq!(jar.cookies(&u).unwrap(), "kept=yes; id=new");
        assert!(
            jar.cookies(&url::Url::parse("https://other.example.org/").unwrap())
                .is_none()
        );
    }

    #[test]
    fn rejected_cookie_and_cross_subdomain_shadowing() {
        use reqwest::cookie::CookieStore;
        let u = url::Url::parse("https://sub.example.org/file").unwrap();
        let jar = SessionCookies::new(&u, Some(" sid = old ; kept = yes "));

        // A rejected cross-origin Set-Cookie (Domain=other.com) does not wipe captured.
        let rejected = reqwest::header::HeaderValue::from_static("sid=evil; Domain=other.com");
        jar.set_cookies(&mut std::iter::once(&rejected), &u);
        assert_eq!(jar.cookies(&u).unwrap(), "sid=old; kept=yes");

        // A path-scoped Set-Cookie for /admin does not wipe captured on /file.
        let other_path = reqwest::header::HeaderValue::from_static("sid=admin; Path=/admin");
        jar.set_cookies(&mut std::iter::once(&other_path), &u);
        assert_eq!(jar.cookies(&u).unwrap(), "sid=old; kept=yes");

        // A cross-subdomain Domain= cookie shadows captured without duplicates.
        let sub = reqwest::header::HeaderValue::from_static(
            "sid=new; Domain=example.org; Path=/; Secure",
        );
        jar.set_cookies(&mut std::iter::once(&sub), &u);
        assert_eq!(jar.cookies(&u).unwrap(), "kept=yes; sid=new");

        // Explicit deletion (Max-Age=0) removes from captured.
        let del = reqwest::header::HeaderValue::from_static("kept=; Max-Age=0; Path=/");
        jar.set_cookies(&mut std::iter::once(&del), &u);
        assert_eq!(jar.cookies(&u).unwrap(), "sid=new");
    }

    #[test]
    fn header_cookies_are_ingested_into_session_cookies() {
        use reqwest::cookie::CookieStore;
        let u = url::Url::parse("https://example.org/dl").unwrap();
        let headers = vec![
            ("Cookie".to_string(), "a=1; b=2".to_string()),
            ("X-Custom".to_string(), "ok".to_string()),
        ];
        let base = crate::http::base_headers(&headers, None, None).unwrap();
        assert!(!base.contains_key(reqwest::header::COOKIE));
        let merged = crate::http::merged_cookies(&headers, Some("c=3"));
        let jar = SessionCookies::new(&u, merged.as_deref());
        assert_eq!(jar.cookies(&u).unwrap(), "a=1; b=2; c=3");
    }

    #[test]
    fn proxy_urls() {
        assert_eq!(
            proxy_url("proxy:3128", &None, &None, false).unwrap(),
            "http://proxy:3128/"
        );
        assert_eq!(
            proxy_url("socks5://h:1080", &None, &None, true).unwrap(),
            "socks5h://h:1080"
        );
        assert_eq!(
            proxy_url("h:1080", &Some("u".into()), &Some("p w".into()), true).unwrap(),
            "socks5h://u:p%20w@h:1080"
        );
        assert!(proxy_url("http://[bad", &None, &None, false).is_err());
    }

    #[test]
    fn clients_build_for_all_preferences() {
        let tls = base_tls_config().unwrap();
        for http in [
            HttpPreference::Http1Only,
            HttpPreference::Auto,
            HttpPreference::Http3Experimental,
        ] {
            for proxy in [
                ProxyConfig::None,
                ProxyConfig::System,
                ProxyConfig::Http {
                    url: "http://127.0.0.1:3128".into(),
                    username: Some("u".into()),
                    password: None,
                },
                ProxyConfig::Socks5 {
                    url: "127.0.0.1:1080".into(),
                    username: None,
                    password: None,
                },
            ] {
                let spec = ClientSpec {
                    proxy,
                    http,
                    connect_timeout: Duration::from_secs(5),
                    read_timeout: Duration::from_secs(5),
                    user_agent: "t".into(),
                    tls: tls.clone(),
                    pool_max_idle: 1,
                    cookies: Default::default(),
                    job: Default::default(),
                };
                build_client(&spec).unwrap();
            }
        }
    }
}
