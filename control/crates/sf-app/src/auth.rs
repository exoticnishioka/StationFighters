use std::{collections::HashMap, sync::Arc};

use axum::http::{header::AUTHORIZATION, HeaderMap};
use sha2::{Digest, Sha256};
use tokio::sync::RwLock;
use uuid::Uuid;

use crate::config::OperatorAccount;

#[derive(Clone, Debug)]
pub struct SessionRecord {
    pub username: String,
    pub operator_name: String,
    pub scopes: Vec<String>,
}

#[derive(Clone, Default)]
pub struct SessionStore {
    sessions: Arc<RwLock<HashMap<String, SessionRecord>>>,
}

impl SessionStore {
    pub async fn login(
        &self,
        operators: &[OperatorAccount],
        username: &str,
        password: &str,
        operator_name: &str,
    ) -> Option<(String, SessionRecord)> {
        let password_hash = sha256_hex(password);
        let operator = operators.iter().find(|operator| {
            operator.username == username && operator.password_sha256 == password_hash
        })?;

        let token = format!("sf_{}", Uuid::new_v4().simple());
        let session = SessionRecord {
            username: operator.username.clone(),
            operator_name: operator_name.to_string(),
            scopes: operator.scopes.clone(),
        };
        self.sessions
            .write()
            .await
            .insert(token.clone(), session.clone());
        Some((token, session))
    }

    pub async fn lookup_from_headers(&self, headers: &HeaderMap) -> Option<SessionRecord> {
        let raw = headers.get(AUTHORIZATION)?.to_str().ok()?;
        let token = raw.strip_prefix("Bearer ")?;
        self.sessions.read().await.get(token).cloned()
    }
}

pub fn has_scope(session: &SessionRecord, required: &str) -> bool {
    session.scopes.iter().any(|scope| scope == required)
}

fn sha256_hex(input: &str) -> String {
    let mut hasher = Sha256::new();
    hasher.update(input.as_bytes());
    format!("{:x}", hasher.finalize())
}
