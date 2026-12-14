use chrono::{DateTime, Utc};
use sqlx::PgPool;
use uuid::Uuid;

use crate::{
    database::Database,
    error::AppError,
    models::{PublicUserRecord, UserRecord},
};

#[derive(Clone)]
pub struct UserRepository {
    pool: PgPool,
}

impl UserRepository {
    pub fn new(database: &Database) -> Self {
        Self {
            pool: database.pool().clone(),
        }
    }

    pub(crate) async fn create(
        &self,
        id: Uuid,
        username: &str,
        email: &str,
        password_hash: &str,
    ) -> Result<UserRecord, AppError> {
        sqlx::query_as::<_, UserRecord>(
            "INSERT INTO users (id, username, email, password_hash) \
             VALUES ($1, $2, $3, $4) \
             RETURNING id, username, email, password_hash, created_at",
        )
        .bind(id)
        .bind(username)
        .bind(email)
        .bind(password_hash)
        .fetch_one(&self.pool)
        .await
        .map_err(|error| {
            if is_unique_violation(&error) {
                AppError::AccountExists
            } else {
                AppError::Database(error)
            }
        })
    }

    pub(crate) async fn find_by_email(&self, email: &str) -> Result<Option<UserRecord>, AppError> {
        Ok(sqlx::query_as::<_, UserRecord>(
            "SELECT id, username, email, password_hash, created_at \
             FROM users WHERE email = $1",
        )
        .bind(email)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub(crate) async fn find_public_by_id(
        &self,
        user_id: Uuid,
    ) -> Result<Option<PublicUserRecord>, AppError> {
        Ok(sqlx::query_as::<_, PublicUserRecord>(
            "SELECT id, username, created_at FROM users WHERE id = $1",
        )
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?)
    }

    pub(crate) async fn update_profile(
        &self,
        user_id: Uuid,
        username: Option<&str>,
        email: Option<&str>,
    ) -> Result<UserRecord, AppError> {
        sqlx::query_as::<_, UserRecord>(
            "UPDATE users \
             SET username = COALESCE($2, username), email = COALESCE($3, email) \
             WHERE id = $1 \
             RETURNING id, username, email, password_hash, created_at",
        )
        .bind(user_id)
        .bind(username)
        .bind(email)
        .fetch_one(&self.pool)
        .await
        .map_err(|error| {
            if is_unique_violation(&error) {
                AppError::AccountExists
            } else {
                AppError::Database(error)
            }
        })
    }

    pub(crate) async fn search_public(
        &self,
        query: &str,
        limit: i64,
        offset: i64,
    ) -> Result<Vec<PublicUserRecord>, AppError> {
        Ok(sqlx::query_as::<_, PublicUserRecord>(
            "SELECT id, username, created_at FROM users \
             WHERE position($1 IN username) > 0 \
             ORDER BY username, id LIMIT $2 OFFSET $3",
        )
        .bind(query)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn count_search(&self, query: &str) -> Result<u64, AppError> {
        let count = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM users WHERE position($1 IN username) > 0",
        )
        .bind(query)
        .fetch_one(&self.pool)
        .await?;
        Ok(count.max(0) as u64)
    }

    pub(crate) async fn all_exist(&self, user_ids: &[Uuid]) -> Result<bool, AppError> {
        if user_ids.is_empty() {
            return Ok(true);
        }
        let count = sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users WHERE id = ANY($1)")
            .bind(user_ids)
            .fetch_one(&self.pool)
            .await?;
        Ok(count.max(0) as usize == user_ids.len())
    }

    /// Loads only the subject and users sharing at least one conversation with the subject.
    pub(crate) async fn presence_for_user(
        &self,
        user_id: Uuid,
    ) -> Result<Vec<(Uuid, DateTime<Utc>)>, AppError> {
        Ok(sqlx::query_as::<_, (Uuid, DateTime<Utc>)>(
            "SELECT u.id, u.last_seen_at FROM users AS u \
             WHERE u.id = $1 OR EXISTS ( \
                 SELECT 1 FROM conversation_members AS mine \
                 INNER JOIN conversation_members AS shared \
                   ON shared.conversation_id = mine.conversation_id \
                  AND shared.user_id = u.id \
                 WHERE mine.user_id = $1 \
             ) ORDER BY u.id",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn last_seen_at(&self, user_id: Uuid) -> Result<DateTime<Utc>, AppError> {
        Ok(
            sqlx::query_scalar::<_, DateTime<Utc>>("SELECT last_seen_at FROM users WHERE id = $1")
                .bind(user_id)
                .fetch_one(&self.pool)
                .await?,
        )
    }

    /// Persists a disconnect time without allowing an older racing cleanup to move it backward.
    pub(crate) async fn touch_last_seen(
        &self,
        user_id: Uuid,
        seen_at: DateTime<Utc>,
    ) -> Result<DateTime<Utc>, AppError> {
        Ok(sqlx::query_scalar::<_, DateTime<Utc>>(
            "UPDATE users SET last_seen_at = GREATEST(last_seen_at, $2) \
             WHERE id = $1 RETURNING last_seen_at",
        )
        .bind(user_id)
        .bind(seen_at)
        .fetch_one(&self.pool)
        .await?)
    }
}

fn is_unique_violation(error: &sqlx::Error) -> bool {
    matches!(
        error,
        sqlx::Error::Database(database_error)
            if database_error.code().as_deref() == Some("23505")
    )
}
