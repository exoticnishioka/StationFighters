use std::path::PathBuf;

use anyhow::{Context, Result};
use reqwest::Client;
use sf_contracts::PublicScoreboardProjection;
use tokio::fs;

use crate::config::FirebaseConfig;

#[derive(Clone)]
pub struct MirrorExporter {
    local_path: PathBuf,
    firebase: FirebaseConfig,
    http_client: Client,
}

#[derive(Clone, Debug)]
pub struct MirrorPublishResult {
    pub local_destination: String,
    pub firebase_destination: Option<String>,
    pub firebase_error: Option<String>,
}

impl MirrorExporter {
    pub fn new(firebase: FirebaseConfig) -> Self {
        Self {
            local_path: PathBuf::from(&firebase.local_mirror_path),
            firebase,
            http_client: Client::new(),
        }
    }

    pub async fn publish(
        &self,
        projection: &PublicScoreboardProjection,
    ) -> Result<MirrorPublishResult> {
        if let Some(parent) = self.local_path.parent() {
            fs::create_dir_all(parent)
                .await
                .with_context(|| format!("failed to create {}", parent.display()))?;
        }
        let serialized = serde_json::to_string_pretty(projection)?;
        fs::write(&self.local_path, serialized)
            .await
            .with_context(|| format!("failed to write {}", self.local_path.display()))?;

        let mut result = MirrorPublishResult {
            local_destination: self.local_path.display().to_string(),
            firebase_destination: None,
            firebase_error: None,
        };

        if self.firebase.enabled
            && !self.firebase.database_url.is_empty()
            && !self.firebase.auth_token.is_empty()
        {
            let database_url = self.firebase.database_url.trim_end_matches('/');
            let mirror_path = self.firebase.mirror_path.trim_matches('/');
            let url = format!(
                "{database_url}/{mirror_path}.json?auth={}",
                self.firebase.auth_token
            );
            result.firebase_destination = Some(url.clone());
            let response = self.http_client.put(&url).json(projection).send().await;
            if let Err(error) = response {
                result.firebase_error = Some(error.to_string());
            }
        }

        Ok(result)
    }
}
