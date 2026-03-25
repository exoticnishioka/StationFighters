use crc32fast::Hasher;
use serde::{Deserialize, Serialize};
use thiserror::Error;

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FieldMessageType {
    Heartbeat,
    HitCandidate,
    RawSnapshot,
    ResetAck,
    Fault,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq)]
pub struct FieldFrame {
    pub protocol_version: u8,
    pub node_id: String,
    pub msg_seq: u64,
    pub monotonic_ms: u64,
    pub message_type: FieldMessageType,
    pub payload: serde_json::Value,
    pub crc32: String,
}

#[derive(Clone, Debug, Serialize, Deserialize, PartialEq, Eq)]
pub struct HitCandidatePayload {
    pub target_id: String,
    pub sensor_value: i64,
}

#[derive(Debug, Error)]
pub enum FieldProtocolError {
    #[error("unsupported protocol version {0}")]
    UnsupportedVersion(u8),
    #[error("crc mismatch")]
    CrcMismatch,
    #[error("json parse failed: {0}")]
    Json(#[from] serde_json::Error),
}

impl FieldFrame {
    pub fn build(
        protocol_version: u8,
        node_id: impl Into<String>,
        msg_seq: u64,
        monotonic_ms: u64,
        message_type: FieldMessageType,
        payload: serde_json::Value,
    ) -> Self {
        let node_id = node_id.into();
        let crc32 = compute_crc32(
            protocol_version,
            &node_id,
            msg_seq,
            monotonic_ms,
            &message_type,
            &payload,
        );
        Self {
            protocol_version,
            node_id,
            msg_seq,
            monotonic_ms,
            message_type,
            payload,
            crc32,
        }
    }

    pub fn parse_json(input: &str) -> Result<Self, FieldProtocolError> {
        let frame = serde_json::from_str::<FieldFrame>(input)?;
        frame.validate()?;
        Ok(frame)
    }

    pub fn validate(&self) -> Result<(), FieldProtocolError> {
        if self.protocol_version != 1 {
            return Err(FieldProtocolError::UnsupportedVersion(
                self.protocol_version,
            ));
        }
        let expected = compute_crc32(
            self.protocol_version,
            &self.node_id,
            self.msg_seq,
            self.monotonic_ms,
            &self.message_type,
            &self.payload,
        );
        if expected != self.crc32 {
            return Err(FieldProtocolError::CrcMismatch);
        }
        Ok(())
    }

    pub fn hit_candidate(&self) -> Result<Option<HitCandidatePayload>, FieldProtocolError> {
        if self.message_type != FieldMessageType::HitCandidate {
            return Ok(None);
        }
        Ok(Some(serde_json::from_value::<HitCandidatePayload>(
            self.payload.clone(),
        )?))
    }
}

fn compute_crc32(
    protocol_version: u8,
    node_id: &str,
    msg_seq: u64,
    monotonic_ms: u64,
    message_type: &FieldMessageType,
    payload: &serde_json::Value,
) -> String {
    let mut hasher = Hasher::new();
    hasher.update(protocol_version.to_string().as_bytes());
    hasher.update(node_id.as_bytes());
    hasher.update(msg_seq.to_string().as_bytes());
    hasher.update(monotonic_ms.to_string().as_bytes());
    hasher.update(format!("{message_type:?}").as_bytes());
    hasher.update(payload.to_string().as_bytes());
    format!("0x{:08X}", hasher.finalize())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_crc() {
        let frame = FieldFrame::build(
            1,
            "node-1",
            7,
            1000,
            FieldMessageType::HitCandidate,
            serde_json::json!({
                "target_id": "t01",
                "sensor_value": 1
            }),
        );
        assert!(frame.validate().is_ok());
        let parsed = frame.hit_candidate().expect("payload").expect("candidate");
        assert_eq!(parsed.target_id, "t01");
    }
}
