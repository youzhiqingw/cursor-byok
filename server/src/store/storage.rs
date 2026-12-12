//! Row accounting and cleanup for disposable observability data.

use serde::{Deserialize, Serialize};
use sqlx::Row;

use crate::Result;

use super::Store;

#[derive(Clone, Copy, Debug, Default, Serialize)]
pub struct StatisticsStorage {
    pub call_count: i64,
    pub trace_count: i64,
    pub database_bytes: u64,
    pub detail_bytes: i64,
    pub summary_bytes: i64,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq)]
#[serde(rename_all = "snake_case")]
pub enum StatisticsStorageScope {
    #[default]
    Details,
    All,
}

#[derive(Clone, Copy, Debug, Default, Deserialize, Eq, PartialEq, Serialize)]
pub struct StatisticsRetentionConfig {
    pub max_age_days: Option<u32>,
    pub max_calls: Option<u32>,
    pub max_detail_bytes: Option<u64>,
}

impl StatisticsRetentionConfig {
    fn is_empty(&self) -> bool {
        self.max_age_days.is_none()
            && self.max_calls.is_none()
            && self.max_detail_bytes.is_none()
    }
}

#[derive(Clone, Copy, Debug, Deserialize, Eq, PartialEq)]
pub struct ClearStatisticsInput {
    pub scope: StatisticsStorageScope,
    #[serde(default)]
    pub max_age_days: Option<u32>,
    #[serde(default)]
    pub max_calls: Option<u32>,
    #[serde(default)]
    pub max_detail_bytes: Option<u64>,
}

const RETENTION_SETTINGS_KEY: &str = "statistics_retention";
const CLEANUP_BATCH_SIZE: i64 = 256;

impl Store {
    pub async fn statistics_storage(&self) -> Result<StatisticsStorage> {
        let row = sqlx::query(
            r#"
            SELECT
                (SELECT COUNT(*) FROM llm_calls) AS call_count,
                (SELECT COUNT(*) FROM cursor_run_traces) AS trace_count,
                (
                    COALESCE((SELECT SUM(byte_count) FROM llm_call_requests), 0)
                    + COALESCE((SELECT SUM(byte_count) FROM llm_call_response_chunks), 0)
                    + COALESCE((
                        SELECT SUM(LENGTH(b.data))
                        FROM cursor_run_trace_artifacts a
                        JOIN blobs b ON b.blob_id = a.blob_id
                    ), 0)
                ) AS detail_bytes,
                (
                    COALESCE((SELECT SUM(LENGTH(usage_json)) FROM llm_calls), 0)
                    + COALESCE((SELECT SUM(LENGTH(error_message)) FROM cursor_run_traces), 0)
                ) AS summary_bytes
            "#,
        )
        .fetch_one(&self.pool)
        .await?;
        Ok(StatisticsStorage {
            call_count: row.try_get("call_count")?,
            trace_count: row.try_get("trace_count")?,
            database_bytes: self.database_size().await?,
            detail_bytes: row.try_get("detail_bytes")?,
            summary_bytes: row.try_get("summary_bytes")?,
        })
    }

    pub async fn clear_statistics_storage(
        &self,
        scope: StatisticsStorageScope,
        retention: impl Into<Option<StatisticsRetentionConfig>>,
    ) -> Result<StatisticsStorage> {
        let limits = retention.into();
        let _write = self.writes.lock().await;
        match (scope, limits) {
            (StatisticsStorageScope::All, None) => {
                let mut tx = self.pool.begin().await?;
                Self::clear_trace_artifacts_tx(&mut tx).await?;
                sqlx::query("DELETE FROM llm_calls")
                    .execute(&mut *tx)
                    .await?;
                sqlx::query("DELETE FROM cursor_run_traces")
                    .execute(&mut *tx)
                    .await?;
                tx.commit().await?;
            }
            (StatisticsStorageScope::All, Some(bounds)) => {
                self.delete_traces_by_age(bounds.max_age_days).await?;
                self.delete_calls_by_age(bounds.max_age_days).await?;
                self.delete_calls_by_limit(bounds.max_calls).await?;
                self.delete_calls_by_bytes(bounds.max_detail_bytes)
                    .await?;
            }
            (StatisticsStorageScope::Details, None) => {
                let mut tx = self.pool.begin().await?;
                Self::clear_detail_storage_tx(&mut tx).await?;
                tx.commit().await?;
            }
            (StatisticsStorageScope::Details, Some(bounds)) => {
                self.delete_calls_by_age(bounds.max_age_days).await?;
                self.delete_calls_by_limit(bounds.max_calls).await?;
                self.delete_calls_by_bytes(bounds.max_detail_bytes)
                    .await?;
            }
        }
        self.compact_database().await?;
        self.statistics_storage().await
    }

    pub async fn retention_config(&self) -> Result<StatisticsRetentionConfig> {
        let value: Option<String> = sqlx::query_scalar(
            "SELECT value_json FROM service_settings WHERE setting_key = ?",
        )
        .bind(RETENTION_SETTINGS_KEY)
        .fetch_optional(&self.pool)
        .await?;
        let Some(value) = value else {
            return Ok(StatisticsRetentionConfig::default());
        };
        Ok(serde_json::from_str(&value)?)
    }

    pub async fn set_retention_config(&self, config: StatisticsRetentionConfig) -> Result<()> {
        let json = serde_json::to_string(&config)?;
        let _write = self.writes.lock().await;
        sqlx::query(
            "INSERT INTO service_settings(setting_key, value_json, updated_at_ms)
             VALUES (?, ?, ?)
             ON CONFLICT(setting_key) DO UPDATE SET
                 value_json = excluded.value_json,
                 updated_at_ms = excluded.updated_at_ms",
        )
        .bind(RETENTION_SETTINGS_KEY)
        .bind(json)
        .bind(super::now_ms())
        .execute(&self.pool)
        .await?;
        Ok(())
    }

    /// Enforces saved retention bounds opportunistically after each LLM call.
    pub async fn enforce_retention(&self) -> Result<()> {
        let limits = self.retention_config().await?;
        if limits.is_empty() {
            return Ok(());
        }
        let _write = self.writes.lock().await;
        let _ = self.delete_calls_by_age(limits.max_age_days).await?;
        let _ = self.delete_calls_by_limit(limits.max_calls).await?;
        let _ = self.delete_calls_by_bytes(limits.max_detail_bytes).await?;
        let _ = self.delete_traces_by_age(limits.max_age_days).await?;
        Ok(())
    }

    pub async fn compact_database(&self) -> Result<()> {
        sqlx::query("PRAGMA wal_checkpoint(TRUNCATE)")
            .execute(&self.pool)
            .await?;
        sqlx::query("VACUUM").execute(&self.pool).await?;
        Ok(())
    }

    pub async fn database_size(&self) -> Result<u64> {
        Ok(tokio::fs::metadata(&self.database_path).await?.len())
    }

    async fn delete_calls_by_age(&self, max_age_days: Option<u32>) -> Result<bool> {
        let Some(max_age_days) = max_age_days else {
            return Ok(false);
        };
        let cutoff = super::now_ms() - (max_age_days as i64 * 86_400_000);
        let result = sqlx::query("DELETE FROM llm_calls WHERE created_at_ms < ?")
            .bind(cutoff)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn delete_calls_by_limit(&self, max_calls: Option<u32>) -> Result<bool> {
        let Some(max_calls) = max_calls else {
            return Ok(false);
        };
        let result = sqlx::query(
            "DELETE FROM llm_calls WHERE call_id IN (
                SELECT call_id FROM llm_calls
                ORDER BY created_at_ms DESC
                LIMIT -1 OFFSET ?
            )",
        )
        .bind(max_calls)
        .execute(&self.pool)
        .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn delete_calls_by_bytes(&self, max_bytes: Option<u64>) -> Result<bool> {
        let Some(max_bytes) = max_bytes else {
            return Ok(false);
        };
        let max_bytes = max_bytes as i64;
        let mut changed = false;
        loop {
            let total: i64 = sqlx::query_scalar(
                r#"
                SELECT COALESCE(SUM(
                    COALESCE((SELECT byte_count FROM llm_call_requests r WHERE r.call_id = c.call_id), 0)
                    + COALESCE((SELECT SUM(byte_count) FROM llm_call_response_chunks s WHERE s.call_id = c.call_id), 0)
                ), 0)
                FROM llm_calls c
                "#,
            )
            .fetch_one(&self.pool)
            .await?;
            if total <= max_bytes {
                return Ok(changed);
            }
            let oldest: Vec<String> = sqlx::query_scalar(
                "SELECT call_id FROM llm_calls ORDER BY created_at_ms ASC LIMIT ?",
            )
            .bind(CLEANUP_BATCH_SIZE)
            .fetch_all(&self.pool)
            .await?;
            if oldest.is_empty() {
                return Ok(changed);
            }
            let mut batch_bytes = 0i64;
            let mut batch_deleted = 0;
            for call_id in &oldest {
                let size: i64 = sqlx::query_scalar(
                    "SELECT COALESCE((SELECT byte_count FROM llm_call_requests WHERE call_id = ?), 0)",
                )
                .bind(call_id)
                .fetch_one(&self.pool)
                .await?;
                sqlx::query("DELETE FROM llm_calls WHERE call_id = ?")
                    .bind(call_id)
                    .execute(&self.pool)
                    .await?;
                batch_bytes += size;
                batch_deleted += 1;
                if total - batch_bytes <= max_bytes || batch_deleted >= CLEANUP_BATCH_SIZE {
                    break;
                }
            }
            if batch_deleted == 0 {
                return Ok(changed);
            }
            changed = true;
        }
    }

    async fn delete_traces_by_age(&self, max_age_days: Option<u32>) -> Result<bool> {
        let Some(max_age_days) = max_age_days else {
            return Ok(false);
        };
        let cutoff = super::now_ms() - (max_age_days as i64 * 86_400_000);
        let result = sqlx::query("DELETE FROM cursor_run_traces WHERE received_at_ms < ?")
            .bind(cutoff)
            .execute(&self.pool)
            .await?;
        Ok(result.rows_affected() > 0)
    }

    async fn clear_detail_storage_tx(
        transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    ) -> Result<()> {
        sqlx::query("DELETE FROM llm_call_requests")
            .execute(&mut **transaction)
            .await?;
        sqlx::query("DELETE FROM llm_call_response_chunks")
            .execute(&mut **transaction)
            .await?;
        Self::clear_trace_artifacts_tx(transaction).await
    }

    async fn clear_trace_artifacts_tx(
        transaction: &mut sqlx::Transaction<'_, sqlx::Sqlite>,
    ) -> Result<()> {
        sqlx::query(
            "CREATE TEMP TABLE IF NOT EXISTS clear_statistics_blob_ids(
                blob_id BLOB PRIMARY KEY
             )",
        )
        .execute(&mut **transaction)
        .await?;
        sqlx::query("DELETE FROM clear_statistics_blob_ids")
            .execute(&mut **transaction)
            .await?;
        sqlx::query(
            "INSERT OR IGNORE INTO clear_statistics_blob_ids(blob_id)
             SELECT blob_id FROM cursor_run_trace_artifacts",
        )
        .execute(&mut **transaction)
        .await?;
        sqlx::query("DELETE FROM cursor_run_trace_artifacts")
            .execute(&mut **transaction)
            .await?;
        sqlx::query(
            "DELETE FROM blobs
             WHERE blob_id IN (SELECT blob_id FROM clear_statistics_blob_ids)
               AND NOT EXISTS (
                   SELECT 1 FROM cursor_run_trace_artifacts a WHERE a.blob_id = blobs.blob_id
               )
               AND NOT EXISTS (
                   SELECT 1 FROM blob_edges e
                   WHERE e.parent_blob_id = blobs.blob_id OR e.child_blob_id = blobs.blob_id
               )",
        )
        .execute(&mut **transaction)
        .await?;
        sqlx::query("DROP TABLE clear_statistics_blob_ids")
            .execute(&mut **transaction)
            .await?;
        Ok(())
    }
}
