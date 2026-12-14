use chat_shared::{ConversationMessage, ReadReceipt};
use chrono::{DateTime, Utc};
use sqlx::{PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::{
    database::Database,
    error::AppError,
    models::{MessageCursor, MessageHistoryResponse, MessageRecord, ReadReceiptRecord},
};

const MESSAGE_COLUMNS: &str = "m.id, m.sequence, m.conversation_id, m.sender_id, \
     u.username AS sender_username, m.client_id, m.content, m.created_at, \
     m.edited_at, m.deleted_at";

#[derive(Clone)]
pub struct MessageRepository {
    pool: PgPool,
}

pub struct PersistedMessage {
    pub message: ConversationMessage,
    pub recipient_ids: Vec<Uuid>,
    pub created: bool,
}

pub struct MessageMutation {
    pub message: ConversationMessage,
    pub recipient_ids: Vec<Uuid>,
    pub changed: bool,
}

pub struct DeletedMessage {
    pub conversation_id: Uuid,
    pub message_id: Uuid,
    pub deleted_at: DateTime<Utc>,
    pub recipient_ids: Vec<Uuid>,
}

pub struct ReadUpdate {
    pub receipt: ReadReceipt,
    pub recipient_ids: Vec<Uuid>,
    pub changed: bool,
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
             SELECT m.id, m.sequence, m.conversation_id, m.sender_id, \
                    u.username AS sender_username, m.client_id, m.content, m.created_at, \
                    m.edited_at, m.deleted_at \
             FROM inserted AS m INNER JOIN users AS u ON u.id = m.sender_id",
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
            self.ensure_member(&mut transaction, conversation_id, sender_id)
                .await?;
            let existing = sqlx::query_as::<_, MessageRecord>(&format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages AS m \
                 INNER JOIN users AS u ON u.id = m.sender_id \
                 WHERE m.sender_id = $1 AND m.client_id = $2"
            ))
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
            member_ids(&mut transaction, conversation_id).await?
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

    /// Returns a descending keyset page reversed into chronological display order.
    /// Tombstones remain in history so concurrent edits/deletions do not shift cursors.
    pub async fn history_for_member(
        &self,
        user_id: Uuid,
        conversation_id: Uuid,
        limit: u64,
        before: Option<&str>,
    ) -> Result<MessageHistoryResponse, AppError> {
        let is_member = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS ( \
                 SELECT 1 FROM conversation_members \
                 WHERE conversation_id = $1 AND user_id = $2 \
             )",
        )
        .bind(conversation_id)
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?;
        if !is_member {
            return Err(AppError::ConversationNotFound);
        }

        let cursor = before.map(MessageCursor::parse).transpose()?;
        let query_limit = limit as i64 + 1;
        let mut records = if let Some(cursor) = cursor {
            sqlx::query_as::<_, MessageRecord>(&format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages AS m \
                 INNER JOIN users AS u ON u.id = m.sender_id \
                 WHERE m.conversation_id = $1 AND m.sequence < $2 \
                   AND EXISTS ( \
                       SELECT 1 FROM conversation_members AS cm \
                       WHERE cm.conversation_id = $1 AND cm.user_id = $3 \
                   ) \
                 ORDER BY m.sequence DESC LIMIT $4"
            ))
            .bind(conversation_id)
            .bind(cursor.sequence)
            .bind(user_id)
            .bind(query_limit)
            .fetch_all(&self.pool)
            .await?
        } else {
            sqlx::query_as::<_, MessageRecord>(&format!(
                "SELECT {MESSAGE_COLUMNS} FROM messages AS m \
                 INNER JOIN users AS u ON u.id = m.sender_id \
                 WHERE m.conversation_id = $1 \
                   AND EXISTS ( \
                       SELECT 1 FROM conversation_members AS cm \
                       WHERE cm.conversation_id = $1 AND cm.user_id = $2 \
                   ) \
                 ORDER BY m.sequence DESC LIMIT $3"
            ))
            .bind(conversation_id)
            .bind(user_id)
            .bind(query_limit)
            .fetch_all(&self.pool)
            .await?
        };

        let has_more = records.len() > limit as usize;
        records.truncate(limit as usize);
        let next_cursor = if has_more {
            records
                .last()
                .map(|record| MessageCursor::encode(record.sequence))
        } else {
            None
        };
        records.reverse();
        Ok(MessageHistoryResponse {
            items: records.into_iter().map(Into::into).collect(),
            next_cursor,
            has_more,
        })
    }

    /// Only the author can edit, and only while still a conversation member.
    /// The row lock serializes concurrent mutation attempts without any in-memory locks.
    pub async fn edit_for_author(
        &self,
        actor_id: Uuid,
        conversation_id: Uuid,
        message_id: Uuid,
        content: &str,
    ) -> Result<MessageMutation, AppError> {
        let mut transaction = self.pool.begin().await?;
        let existing =
            lock_author_message(&mut transaction, actor_id, conversation_id, message_id).await?;
        if existing.content == content {
            transaction.commit().await?;
            return Ok(MessageMutation {
                message: existing.into(),
                recipient_ids: Vec::new(),
                changed: false,
            });
        }

        let updated = sqlx::query_as::<_, MessageRecord>(
            "WITH updated AS ( \
                 UPDATE messages SET content = $4, edited_at = NOW() \
                 WHERE id = $1 AND conversation_id = $2 AND sender_id = $3 \
                   AND deleted_at IS NULL \
                 RETURNING * \
             ) \
             SELECT m.id, m.sequence, m.conversation_id, m.sender_id, \
                    u.username AS sender_username, m.client_id, m.content, m.created_at, \
                    m.edited_at, m.deleted_at \
             FROM updated AS m INNER JOIN users AS u ON u.id = m.sender_id",
        )
        .bind(message_id)
        .bind(conversation_id)
        .bind(actor_id)
        .bind(content)
        .fetch_one(&mut *transaction)
        .await?;
        let recipient_ids = member_ids(&mut transaction, conversation_id).await?;
        transaction.commit().await?;
        Ok(MessageMutation {
            message: updated.into(),
            recipient_ids,
            changed: true,
        })
    }

    /// Soft deletion erases content but preserves the tombstone, ownership and ordering metadata.
    pub async fn delete_for_author(
        &self,
        actor_id: Uuid,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<DeletedMessage, AppError> {
        let mut transaction = self.pool.begin().await?;
        lock_author_message(&mut transaction, actor_id, conversation_id, message_id).await?;
        let deleted_at = sqlx::query_scalar::<_, DateTime<Utc>>(
            "UPDATE messages SET content = '', deleted_at = NOW() \
             WHERE id = $1 AND conversation_id = $2 AND sender_id = $3 \
               AND deleted_at IS NULL \
             RETURNING deleted_at",
        )
        .bind(message_id)
        .bind(conversation_id)
        .bind(actor_id)
        .fetch_one(&mut *transaction)
        .await?;
        let recipient_ids = member_ids(&mut transaction, conversation_id).await?;
        transaction.commit().await?;
        Ok(DeletedMessage {
            conversation_id,
            message_id,
            deleted_at,
            recipient_ids,
        })
    }

    /// Advances a member's read position atomically. Concurrent older receipts are no-ops.
    pub async fn mark_read(
        &self,
        user_id: Uuid,
        conversation_id: Uuid,
        message_id: Uuid,
    ) -> Result<ReadUpdate, AppError> {
        let mut transaction = self.pool.begin().await?;
        self.ensure_member(&mut transaction, conversation_id, user_id)
            .await?;
        let target_sequence = sqlx::query_scalar::<_, i64>(
            "SELECT sequence FROM messages WHERE id = $1 AND conversation_id = $2",
        )
        .bind(message_id)
        .bind(conversation_id)
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or(AppError::MessageNotFound)?;

        let updated = sqlx::query_as::<_, ReadReceiptRecord>(
            "INSERT INTO conversation_reads AS reads ( \
                 conversation_id, user_id, last_read_message_id, last_read_at \
             ) VALUES ($1, $2, $3, NOW()) \
             ON CONFLICT (conversation_id, user_id) DO UPDATE SET \
                 last_read_message_id = EXCLUDED.last_read_message_id, \
                 last_read_at = NOW() \
             WHERE ( \
                 SELECT current_message.sequence FROM messages AS current_message \
                 WHERE current_message.id = reads.last_read_message_id \
             ) < $4 \
             RETURNING conversation_id, user_id, last_read_message_id, last_read_at",
        )
        .bind(conversation_id)
        .bind(user_id)
        .bind(message_id)
        .bind(target_sequence)
        .fetch_optional(&mut *transaction)
        .await?;

        let (receipt, changed) = if let Some(updated) = updated {
            (updated, true)
        } else {
            (
                sqlx::query_as::<_, ReadReceiptRecord>(
                    "SELECT conversation_id, user_id, last_read_message_id, last_read_at \
                     FROM conversation_reads WHERE conversation_id = $1 AND user_id = $2",
                )
                .bind(conversation_id)
                .bind(user_id)
                .fetch_one(&mut *transaction)
                .await?,
                false,
            )
        };
        let recipient_ids = if changed {
            member_ids(&mut transaction, conversation_id).await?
        } else {
            Vec::new()
        };
        transaction.commit().await?;
        Ok(ReadUpdate {
            receipt: receipt.into(),
            recipient_ids,
            changed,
        })
    }

    async fn ensure_member(
        &self,
        transaction: &mut Transaction<'_, Postgres>,
        conversation_id: Uuid,
        user_id: Uuid,
    ) -> Result<(), AppError> {
        let is_member = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS ( \
                 SELECT 1 FROM conversation_members \
                 WHERE conversation_id = $1 AND user_id = $2 \
             )",
        )
        .bind(conversation_id)
        .bind(user_id)
        .fetch_one(&mut **transaction)
        .await?;
        if is_member {
            Ok(())
        } else {
            Err(AppError::ConversationNotFound)
        }
    }
}

async fn lock_author_message(
    transaction: &mut Transaction<'_, Postgres>,
    actor_id: Uuid,
    conversation_id: Uuid,
    message_id: Uuid,
) -> Result<MessageRecord, AppError> {
    let is_member = sqlx::query_scalar::<_, bool>(
        "SELECT EXISTS ( \
             SELECT 1 FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2 \
         )",
    )
    .bind(conversation_id)
    .bind(actor_id)
    .fetch_one(&mut **transaction)
    .await?;
    if !is_member {
        return Err(AppError::ConversationNotFound);
    }

    let record = sqlx::query_as::<_, MessageRecord>(&format!(
        "SELECT {MESSAGE_COLUMNS} FROM messages AS m \
         INNER JOIN users AS u ON u.id = m.sender_id \
         WHERE m.id = $1 AND m.conversation_id = $2 \
         FOR UPDATE OF m"
    ))
    .bind(message_id)
    .bind(conversation_id)
    .fetch_optional(&mut **transaction)
    .await?
    .ok_or(AppError::MessageNotFound)?;
    if record.sender_id != actor_id {
        return Err(AppError::Forbidden);
    }
    if record.deleted_at.is_some() {
        return Err(AppError::MessageNotFound);
    }
    Ok(record)
}

async fn member_ids(
    transaction: &mut Transaction<'_, Postgres>,
    conversation_id: Uuid,
) -> Result<Vec<Uuid>, AppError> {
    Ok(sqlx::query_scalar::<_, Uuid>(
        "SELECT user_id FROM conversation_members WHERE conversation_id = $1",
    )
    .bind(conversation_id)
    .fetch_all(&mut **transaction)
    .await?)
}
