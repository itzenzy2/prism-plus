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
        let spec = item.request.as_ref().context("No torrent data")?;
        let hash = jobs::torrent_hash(&item).filter(|h| engine.is_managed(h));
        let meta = match hash.as_ref() {
            Some(h) => engine
                .meta(h)
                .context("Torrent metadata is still loading")?,
            None => {
                engine
                    .inspect(&serde_json::from_value(spec["source"].clone())?)
                    .await?
            }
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
            if let Some(h) = &hash {
                engine.select_files(h, &files).await?;
                engine.configure(h, item.speed_limit, options.upload_bps, options.sequential);
            } else {
                anyhow::ensure!(
                    !item.status.is_active(),
                    "Wait until the torrent has started"
                );
            }
            self.with_item(id, |i| {
                if let Some(spec) = i.request.as_mut() {
                    spec["onlyFiles"] = serde_json::json!(files);
                    spec["torrentOptions"] = serde_json::json!(options);
                    i.size = Some(size);
                }
            });
            return Ok(serde_json::Value::Null);
        }
        Ok(
            serde_json::json!({"meta":meta,"selected":spec["onlyFiles"],"options":TorrentOptions::for_item(&item,&self.settings())}),
        )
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
}
