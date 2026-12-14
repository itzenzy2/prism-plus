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
    origin: Option<url::Origin>,
    captured: std::sync::Mutex<Vec<(String, String)>>,
}

impl SessionCookies {
    pub fn new(url: &url::Url, cookies: Option<&str>) -> Self {
        let captured = cookies
            .unwrap_or_default()
            .split(';')
            .filter_map(|s| s.trim().split_once('='))
            .map(|(k, v)| (k.to_owned(), v.to_owned()))
            .collect();
        Self {
            origin: Some(url.origin()),
            captured: std::sync::Mutex::new(captured),
            ..Default::default()
        }
    }
}

impl reqwest::cookie::CookieStore for SessionCookies {
    fn set_cookies(
        &self,
        headers: &mut dyn Iterator<Item = &reqwest::header::HeaderValue>,
        url: &url::Url,
    ) {
        let same = self.origin.as_ref() == Some(&url.origin());
        self.jar.set_cookies(
            &mut headers.inspect(|h| {
                if same
                    && let Ok(raw) = h.to_str()
                    && let Some((name, _)) = raw.split_once('=')
                {
                    self.captured
                        .lock()
                        .unwrap()
                        .retain(|(k, _)| k != name.trim());
                }
            }),
            url,
        );
    }

    fn cookies(&self, url: &url::Url) -> Option<reqwest::header::HeaderValue> {
        let learned = self.jar.cookies(url);
        if self.origin.as_ref() != Some(&url.origin()) {
            return learned;
        }
        let mut parts: Vec<_> = self
            .captured
            .lock()
            .unwrap()
            .iter()
            .map(|(k, v)| format!("{k}={v}"))
            .collect();
        if let Some(h) = learned
            && let Ok(raw) = h.to_str()
        {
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
                job.emit(crate::DownloadEvent::HttpLog {
                    line: format!(
                        "{} {from} -> {}",
                        attempt.status().as_u16(),
                        attempt.url().host_str().unwrap_or("-")
                    ),
                });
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
