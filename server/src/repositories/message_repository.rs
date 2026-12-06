use chat_shared::ConversationMessage;
use chrono::{DateTime, Utc};
use sqlx::{FromRow, PgPool};
use uuid::Uuid;

use crate::{database::Database, error::AppError};

#[derive(Clone)]
pub struct MessageRepository {
    pool: PgPool,
}

#[derive(FromRow)]
struct MessageRecord {
    id: Uuid,
    conversation_id: Uuid,
    sender_id: Uuid,
    sender_username: String,
    client_id: Uuid,
    content: String,
    created_at: DateTime<Utc>,
}

impl From<MessageRecord> for ConversationMessage {
    fn from(record: MessageRecord) -> Self {
        Self {
            id: record.id,
            conversation_id: record.conversation_id,
            sender_id: record.sender_id,
            sender_username: record.sender_username,
            client_id: record.client_id,
            content: record.content,
            created_at: record.created_at,
        }
    }
}

pub struct PersistedMessage {
    pub message: ConversationMessage,
    pub recipient_ids: Vec<Uuid>,
    pub created: bool,
}

impl MessageRepository {
    pub fn new(database: &Database) -> Self {
        Self {
            pool: database.pool().clone(),
        }
    }

    /// Persists only while the sender is a member. The unique sender/client key makes
    /// retries idempotent, including concurrent retries of the same logical message.
    pub async fn persist_for_member(
        &self,
        sender_id: Uuid,
        conversation_id: Uuid,
        client_id: Uuid,
        content: &str,
    ) -> Result<PersistedMessage, AppError> {
        let mut transaction = self.pool.begin().await?;
        let inserted = sqlx::query_as::<_, MessageRecord>(
            "WITH inserted AS ( \
                 INSERT INTO messages (id, conversation_id, sender_id, client_id, content) \
                 SELECT $1, $2, $3, $4, $5 \
                 WHERE EXISTS ( \
                     SELECT 1 FROM conversation_members \
                     WHERE conversation_id = $2 AND user_id = $3 \
                 ) \
                 ON CONFLICT (sender_id, client_id) DO NOTHING \
                 RETURNING * \
             ) \
             SELECT inserted.id, inserted.conversation_id, inserted.sender_id, \
                    u.username AS sender_username, inserted.client_id, inserted.content, \
                    inserted.created_at \
             FROM inserted INNER JOIN users AS u ON u.id = inserted.sender_id",
        )
        .bind(Uuid::new_v4())
        .bind(conversation_id)
        .bind(sender_id)
        .bind(client_id)
        .bind(content)
        .fetch_optional(&mut *transaction)
        .await?;

        let (record, created) = if let Some(record) = inserted {
            (record, true)
        } else {
            let is_member = sqlx::query_scalar::<_, bool>(
                "SELECT EXISTS ( \
                     SELECT 1 FROM conversation_members \
                     WHERE conversation_id = $1 AND user_id = $2 \
                 )",
            )
            .bind(conversation_id)
            .bind(sender_id)
            .fetch_one(&mut *transaction)
            .await?;
            if !is_member {
                return Err(AppError::ConversationNotFound);
            }

            let existing = sqlx::query_as::<_, MessageRecord>(
                "SELECT m.id, m.conversation_id, m.sender_id, u.username AS sender_username, \
                        m.client_id, m.content, m.created_at \
                 FROM messages AS m INNER JOIN users AS u ON u.id = m.sender_id \
                 WHERE m.sender_id = $1 AND m.client_id = $2",
            )
            .bind(sender_id)
            .bind(client_id)
            .fetch_optional(&mut *transaction)
            .await?
            .ok_or(AppError::ConversationNotFound)?;
            if existing.conversation_id != conversation_id || existing.content != content {
                return Err(AppError::MessageConflict);
            }
            (existing, false)
        };

        let recipient_ids = if created {
            sqlx::query_scalar::<_, Uuid>(
                "SELECT user_id FROM conversation_members WHERE conversation_id = $1",
            )
            .bind(conversation_id)
            .fetch_all(&mut *transaction)
            .await?
        } else {
            Vec::new()
        };
        transaction.commit().await?;

        Ok(PersistedMessage {
            message: record.into(),
            recipient_ids,
            created,
        })
    }
}
