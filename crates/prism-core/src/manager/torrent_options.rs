use super::*;

#[derive(Clone, Copy, Debug, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", default)]
pub struct TorrentOptions {
    pub upload_bps: u64,
    pub seed_percent: u32,
    pub sequential: bool,
}

impl TorrentOptions {
    pub(super) fn for_item(item: &DownloadItem, settings: &Settings) -> Self {
        item.request
            .as_ref()
            .and_then(|s| s.get("torrentOptions"))
            .and_then(|v| serde_json::from_value(v.clone()).ok())
            .unwrap_or(Self {
                upload_bps: 0,
                seed_percent: settings.connection.torrent_seed_percent,
                sequential: settings.connection.torrent_sequential,
            })
    }

    pub(super) fn seed(&self, uploaded: u64, total: u64) -> bool {
        (uploaded as u128) * 100 < (total as u128) * u128::from(self.seed_percent)
    }
}

fn resolve_source(item: &DownloadItem) -> Result<prism_torrent::TorrentSource> {
    if let Some(src) = item
        .request
        .as_ref()
        .and_then(|s| s.get("source"))
        .filter(|s| !s.is_null())
    {
        return serde_json::from_value(src.clone()).context("unreadable torrent source");
    }
    if super::capture::is_torrent_link(&item.url) {
        return Ok(prism_torrent::TorrentSource::Url(
            item.url.trim().to_string(),
        ));
    }
    item.request.as_ref().context("No torrent data")?;
    anyhow::bail!("missing torrent source")
}

impl Core {
    pub async fn torrent_options(
        &self,
        id: &str,
        change: Option<(TorrentOptions, Vec<usize>)>,
    ) -> Result<serde_json::Value> {
        let item = self.item(id).context("Unknown torrent")?;
        anyhow::ensure!(
            item.kind == ItemKind::Torrent && item.status != Status::Completed && !item.trashed,
            "Select an unfinished torrent"
        );
        let engine = self.torrent_engine().await?;
        let hash = jobs::torrent_hash(&item).filter(|h| engine.is_managed(h));
        let meta = match hash.as_ref() {
            Some(h) => engine
                .meta(h)
                .context("Torrent metadata is still loading")?,
            None => engine.inspect(&resolve_source(&item)?).await?,
        };
        if let Some((options, files)) = change {
            let selected: HashSet<_> = files.iter().copied().collect();
            anyhow::ensure!(
                !files.is_empty()
                    && selected.len() == files.len()
                    && meta
                        .files
                        .iter()
                        .filter(|f| selected.contains(&f.index))
                        .count()
                        == files.len(),
                "Invalid file selection"
            );
            let size: u64 = meta
                .files
                .iter()
                .filter(|f| selected.contains(&f.index))
                .map(|f| f.size)
                .sum();
            if hash.is_none() {
                anyhow::ensure!(
                    !item.status.is_active(),
                    "Wait until the torrent has started"
                );
            }
            let prev = self
                .with_item(id, |i| {
                    let prev_had_req = i.request.is_some();
                    let prev_only = i.request.as_ref().and_then(|s| s.get("onlyFiles")).cloned();
                    let prev_opts = i
                        .request
                        .as_ref()
                        .and_then(|s| s.get("torrentOptions"))
                        .cloned();
                    let prev_size = i.size;
                    let spec = i.request.get_or_insert_with(|| serde_json::json!({}));
                    if let Some(obj) = spec.as_object_mut() {
                        obj.insert("onlyFiles".into(), serde_json::json!(files));
                        obj.insert("torrentOptions".into(), serde_json::json!(options));
                    }
                    i.size = Some(size);
                    (prev_had_req, prev_only, prev_opts, prev_size)
                })
                .context("Unknown torrent")?;
            if let Some(h) = &hash {
                if let Err(e) = engine.select_files(h, &files).await {
                    let (prev_had_req, prev_only, prev_opts, prev_size) = prev;
                    self.with_item(id, |i| {
                        if !prev_had_req {
                            i.request = None;
                        } else if let Some(obj) = i.request.as_mut().and_then(|s| s.as_object_mut())
                        {
                            match prev_only {
                                Some(v) => {
                                    obj.insert("onlyFiles".into(), v);
                                }
                                None => {
                                    obj.remove("onlyFiles");
                                }
                            }
                            match prev_opts {
                                Some(v) => {
                                    obj.insert("torrentOptions".into(), v);
                                }
                                None => {
                                    obj.remove("torrentOptions");
                                }
                            }
                        }
                        i.size = prev_size;
                    });
                    return Err(e);
                }
                let speed_limit = self.item(id).map_or(item.speed_limit, |i| i.speed_limit);
                engine.configure(h, speed_limit, options.upload_bps, options.sequential);
            }
            return Ok(serde_json::Value::Null);
        }
        let selected = item
            .request
            .as_ref()
            .and_then(|s| s.get("onlyFiles"))
            .cloned()
            .unwrap_or(serde_json::Value::Null);
        Ok(serde_json::json!({
            "meta": meta,
            "selected": selected,
            "options": TorrentOptions::for_item(&item, &self.settings())
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn seeding_stops_exactly_at_ratio() {
        let mut opts = TorrentOptions::default();
        assert!(!opts.seed(0, 100));
        opts.seed_percent = 150;
        assert!(opts.seed(149, 100));
        assert!(!opts.seed(150, 100));
        assert!(!opts.seed(0, 0));
    }

    #[test]
    fn resolves_torrent_link_when_request_source_is_absent() {
        let mut item = DownloadItem {
            kind: ItemKind::Torrent,
            url: "https://example.com/distro.torrent".into(),
            request: Some(serde_json::json!({"url": "https://example.com/distro.torrent"})),
            ..Default::default()
        };
        assert_eq!(
            resolve_source(&item).unwrap(),
            prism_torrent::TorrentSource::Url("https://example.com/distro.torrent".into())
        );

        item.request = Some(serde_json::json!({"source": null}));
        assert_eq!(
            resolve_source(&item).unwrap(),
            prism_torrent::TorrentSource::Url("https://example.com/distro.torrent".into())
        );

        item.request = Some(serde_json::json!({
            "source": {"type": "url", "value": "https://mirror.example/other.torrent"}
        }));
        assert_eq!(
            resolve_source(&item).unwrap(),
            prism_torrent::TorrentSource::Url("https://mirror.example/other.torrent".into())
        );

        item.url = "https://example.com/not-a-torrent.zip".into();
        item.request = Some(serde_json::json!({}));
        assert!(resolve_source(&item).is_err());
    }
}
