use chrono::{DateTime, Utc};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{database::Database, error::AppError, models::UserRecord};

#[derive(Clone)]
pub struct SessionRepository {
    pool: PgPool,
}

impl SessionRepository {
    pub fn new(database: &Database) -> Self {
        Self {
            pool: database.pool().clone(),
        }
    }

    pub(crate) async fn create(
        &self,
        id: Uuid,
        user_id: Uuid,
        expires_at: DateTime<Utc>,
    ) -> Result<(), AppError> {
        sqlx::query("INSERT INTO auth_sessions (id, user_id, expires_at) VALUES ($1, $2, $3)")
            .bind(id)
            .bind(user_id)
            .bind(expires_at)
            .execute(&self.pool)
            .await?;
        Ok(())
    }

    pub(crate) async fn find_active_user(
        &self,
        session_id: Uuid,
        user_id: Uuid,
    ) -> Result<Option<UserRecord>, AppError> {
        Ok(sqlx::query_as::<_, UserRecord>(
            "SELECT u.id, u.username, u.email, u.password_hash, u.created_at \
             FROM auth_sessions AS s \
             INNER JOIN users AS u ON u.id = s.user_id \
             WHERE s.id = $1 AND s.user_id = $2 \
               AND s.revoked_at IS NULL AND s.expires_at > NOW()",
        )
        .bind(session_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub(crate) async fn revoke(&self, session_id: Uuid, user_id: Uuid) -> Result<bool, AppError> {
        let result = sqlx::query(
            "UPDATE auth_sessions SET revoked_at = NOW() \
             WHERE id = $1 AND user_id = $2 AND revoked_at IS NULL",
        )
        .bind(session_id)
        .bind(user_id)
        .execute(&self.pool)
        .await?;

        Ok(result.rows_affected() > 0)
    }
}
