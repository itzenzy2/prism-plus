//! One browser handoff at a time. Credentials stay in the core and are consumed once.
use super::*;
use prism_engine::{DownloadRequest, HttpPreference, ResumeState};
use std::time::Instant;
use url::Url;

pub(super) struct PendingRefresh {
    id: String,
    until: Instant,
    candidate: Option<NewItem>,
}

fn http_url(raw: &str) -> Result<Url> {
    let u = Url::parse(raw.trim())?;
    anyhow::ensure!(
        matches!(u.scheme(), "http" | "https")
            && u.host().is_some()
            && u.username().is_empty()
            && u.password().is_none(),
        "Use an HTTP or HTTPS address without embedded credentials"
    );
    Ok(u)
}

fn eligible(i: &DownloadItem) -> bool {
    !i.trashed
        && i.kind == ItemKind::Http
        && matches!(i.status, Status::Paused | Status::Failed | Status::Idle)
}

fn matches_capture(i: &DownloadItem, n: &NewItem) -> bool {
    if !eligible(i)
        || !n
            .file_name
            .as_deref()
            .is_some_and(|name| name.eq_ignore_ascii_case(&i.file_name))
        || i.size.zip(n.size).is_some_and(|(a, b)| a != b)
    {
        return false;
    }
    let same = |a: &str, b: &str| {
        http_url(a)
            .ok()
            .zip(http_url(b).ok())
            .is_some_and(|(a, b)| a.origin() == b.origin())
    };
    same(&i.url, &n.url)
        || i.referer
            .as_deref()
            .zip(n.referer.as_deref())
            .is_some_and(|(a, b)| same(a, b))
}

fn validate(item: &DownloadItem, p: &prism_engine::ProbeInfo) -> Result<()> {
    let state = item
        .resume
        .clone()
        .map(serde_json::from_value::<ResumeState>)
        .transpose()?;
    let expected = state.as_ref().and_then(|r| r.total_size).or(item.size);
    if let Some(size) = expected {
        anyhow::ensure!(
            p.size == Some(size),
            "The new file size differs or could not be verified"
        );
    }
    if let Some(r) = state.as_ref() {
        if let Some(tag) = &r.etag {
            anyhow::ensure!(
                p.etag.as_ref() == Some(tag),
                "The file ETag changed or is missing"
            );
        } else if let Some(date) = &r.last_modified {
            anyhow::ensure!(
                p.last_modified.as_ref() == Some(date),
                "The file modification date changed or is missing"
            );
        }
        anyhow::ensure!(
            r.content_encoding == p.content_encoding,
            "The file encoding changed"
        );
    }
    if item.downloaded > 0 || state.as_ref().is_some_and(|r| r.downloaded() > 0) {
        anyhow::ensure!(
            p.resumable && state.as_ref().is_some_and(|r| r.resumable) && expected.is_some(),
            "Cannot safely resume this partial file"
        );
    }
    Ok(())
}

impl Core {
    pub fn wait_for_address(&self, id: &str, enable: bool) -> Result<()> {
        let mut s = self.0.state.lock();
        if !enable {
            if s.refresh.as_ref().is_some_and(|p| p.id == id) {
                s.refresh = None;
            }
            return Ok(());
        }
        anyhow::ensure!(
            s.items.get(id).is_some_and(eligible),
            "Pause the HTTP download before refreshing"
        );
        anyhow::ensure!(
            !s.refresh
                .as_ref()
                .is_some_and(|p| p.id != id && p.until > Instant::now()),
            "Another download is waiting for an address"
        );
        s.refresh = Some(PendingRefresh {
            id: id.into(),
            until: Instant::now() + Duration::from_secs(120),
            candidate: None,
        });
        Ok(())
    }

    pub(super) fn offer_refresh(&self, n: &NewItem) -> bool {
        let mut s = self.0.state.lock();
        let Some(p) = &s.refresh else { return false };
        if p.until <= Instant::now() {
            s.refresh = None;
            return false;
        }
        if p.candidate.is_some() || !s.items.get(&p.id).is_some_and(|i| matches_capture(i, n)) {
            return false;
        }
        s.refresh.as_mut().unwrap().candidate = Some(n.clone());
        true
    }

    pub async fn refresh_address(&self, id: &str, url: Option<String>) -> Result<bool> {
        let item = self.item(id).context("Unknown download")?;
        anyhow::ensure!(eligible(&item), "Pause the HTTP download before refreshing");
        let settings = self.settings();
        let mut req: DownloadRequest =
            serde_json::from_value(item.request.clone().context("Missing request")?)?;
        anyhow::ensure!(
            req.method == prism_engine::HttpMethod::Get,
            "Only GET downloads can be refreshed"
        );
        if let Some(raw) = url {
            let new_url = http_url(&raw)?;
            if req.url.origin() != new_url.origin() {
                req.cookies = None;
                req.auth = None;
                req.headers.clear();
                req.referer = None;
            }
            req.url = new_url;
        } else {
            let mut s = self.0.state.lock();
            let p = s
                .refresh
                .as_ref()
                .filter(|p| p.id == id && p.until > Instant::now())
                .context("Browser refresh expired. Try again.")?;
            if p.candidate.is_none() {
                return Ok(false);
            }
            let n = s.refresh.take().unwrap().candidate.unwrap();
            let fresh: DownloadRequest = serde_json::from_value(jobs::request_json(&n, &settings))?;
            req.url = http_url(fresh.url.as_str())?;
            req.cookies = fresh.cookies;
            req.auth = None;
            req.headers = fresh.headers;
            req.referer = fresh.referer;
            req.user_agent = fresh.user_agent;
        }
        req.mirrors.clear();
        req.destination.file_name = Some(item.file_name.clone());
        let mut probe = req.clone();
        probe.expect_file = true;
        probe.http = HttpPreference::Auto;
        probe.proxy = Some(jobs::proxy_for(&settings, &probe.url));
        crate::huggingface::authorize(&mut probe, &settings);
        let p =
            tokio::time::timeout(Duration::from_secs(20), self.0.engine.probe(&probe)).await??;
        validate(&item, &p)?;
        let mut updated = item.clone();
        updated.url = req.url.to_string();
        updated.final_url = None;
        updated.referer = req.referer.clone();
        updated.mirrors.clear();
        updated.request = Some(serde_json::to_value(&req)?);
        updated.size = p.size.or(item.size);
        updated.error = None;
        updated.status = Status::Paused;
        jobs::set_request_url(&mut updated, req.url.as_str());
        {
            let mut s = self.0.state.lock();
            anyhow::ensure!(
                !s.jobs.contains_key(id) && s.items.get(id).is_some_and(|i| i == &item),
                "Download changed while checking the link. Try again."
            );
            self.0.db.upsert_download(&updated)?;
            s.items.insert(id.into(), updated.clone());
        }
        self.emit(CoreEvent::ItemUpdated(updated));
        self.start_items(&[id.to_owned()]);
        Ok(true)
    }
}
