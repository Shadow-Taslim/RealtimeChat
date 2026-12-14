use std::collections::HashMap;

use sqlx::{FromRow, PgPool, Postgres, Transaction};
use uuid::Uuid;

use crate::{
    database::Database,
    error::AppError,
    models::{ConversationMemberRecord, ConversationRecord, ConversationResponse, MessageRecord},
};

#[derive(Clone)]
pub struct ConversationRepository {
    pool: PgPool,
}

#[derive(FromRow)]
struct ManagedConversation {
    kind: String,
    actor_role: Option<String>,
}

impl ConversationRepository {
    pub fn new(database: &Database) -> Self {
        Self {
            pool: database.pool().clone(),
        }
    }

    pub(crate) async fn create_direct(
        &self,
        first_user_id: Uuid,
        second_user_id: Uuid,
    ) -> Result<(Uuid, bool), AppError> {
        let (low, high) = if first_user_id < second_user_id {
            (first_user_id, second_user_id)
        } else {
            (second_user_id, first_user_id)
        };
        let mut transaction = self.pool.begin().await?;
        let inserted = sqlx::query_scalar::<_, Uuid>(
            "INSERT INTO conversations (id, kind, direct_user_low, direct_user_high) \
             VALUES ($1, 'direct', $2, $3) \
             ON CONFLICT (direct_user_low, direct_user_high) WHERE kind = 'direct' \
             DO NOTHING RETURNING id",
        )
        .bind(Uuid::new_v4())
        .bind(low)
        .bind(high)
        .fetch_optional(&mut *transaction)
        .await
        .map_err(map_membership_write_error)?;

        let (conversation_id, created) = if let Some(conversation_id) = inserted {
            sqlx::query(
                "INSERT INTO conversation_members (conversation_id, user_id, role) \
                 SELECT $1, member_id, 'member' FROM UNNEST($2::uuid[]) AS member_id",
            )
            .bind(conversation_id)
            .bind(vec![low, high])
            .execute(&mut *transaction)
            .await
            .map_err(map_membership_write_error)?;
            (conversation_id, true)
        } else {
            (
                sqlx::query_scalar::<_, Uuid>(
                    "SELECT id FROM conversations \
                     WHERE kind = 'direct' AND direct_user_low = $1 AND direct_user_high = $2",
                )
                .bind(low)
                .bind(high)
                .fetch_one(&mut *transaction)
                .await?,
                false,
            )
        };

        transaction.commit().await?;
        Ok((conversation_id, created))
    }

    pub(crate) async fn create_group(
        &self,
        owner_id: Uuid,
        name: &str,
        member_ids: &[Uuid],
    ) -> Result<Uuid, AppError> {
        let mut all_members = Vec::with_capacity(member_ids.len() + 1);
        all_members.push(owner_id);
        all_members.extend_from_slice(member_ids);

        let mut transaction = self.pool.begin().await?;
        let conversation_id = sqlx::query_scalar::<_, Uuid>(
            "INSERT INTO conversations (id, kind, name) VALUES ($1, 'group', $2) RETURNING id",
        )
        .bind(Uuid::new_v4())
        .bind(name)
        .fetch_one(&mut *transaction)
        .await?;
        sqlx::query(
            "INSERT INTO conversation_members (conversation_id, user_id, role) \
             SELECT $1, member_id, CASE WHEN member_id = $2 THEN 'owner' ELSE 'member' END \
             FROM UNNEST($3::uuid[]) AS member_id",
        )
        .bind(conversation_id)
        .bind(owner_id)
        .bind(all_members)
        .execute(&mut *transaction)
        .await
        .map_err(map_membership_write_error)?;
        transaction.commit().await?;
        Ok(conversation_id)
    }

    pub(crate) async fn list_for_user(
        &self,
        user_id: Uuid,
        limit: i64,
        offset: i64,
    ) -> Result<(Vec<ConversationResponse>, u64), AppError> {
        let total = sqlx::query_scalar::<_, i64>(
            "SELECT COUNT(*) FROM conversation_members WHERE user_id = $1",
        )
        .bind(user_id)
        .fetch_one(&self.pool)
        .await?;
        let conversations = sqlx::query_as::<_, ConversationRecord>(
            "SELECT c.id, c.kind, c.name, c.created_at \
             FROM conversations AS c \
             INNER JOIN conversation_members AS cm ON cm.conversation_id = c.id \
             WHERE cm.user_id = $1 \
             ORDER BY c.created_at DESC, c.id DESC LIMIT $2 OFFSET $3",
        )
        .bind(user_id)
        .bind(limit)
        .bind(offset)
        .fetch_all(&self.pool)
        .await?;
        let responses = self.load_responses(user_id, conversations).await?;
        Ok((responses, total.max(0) as u64))
    }

    pub(crate) async fn find_for_member(
        &self,
        conversation_id: Uuid,
        user_id: Uuid,
    ) -> Result<ConversationResponse, AppError> {
        let conversation = sqlx::query_as::<_, ConversationRecord>(
            "SELECT c.id, c.kind, c.name, c.created_at \
             FROM conversations AS c \
             INNER JOIN conversation_members AS cm ON cm.conversation_id = c.id \
             WHERE c.id = $1 AND cm.user_id = $2",
        )
        .bind(conversation_id)
        .bind(user_id)
        .fetch_optional(&self.pool)
        .await?
        .ok_or(AppError::ConversationNotFound)?;
        let mut responses = self.load_responses(user_id, vec![conversation]).await?;
        responses.pop().ok_or(AppError::ConversationNotFound)
    }

    /// Presence changes are visible to the subject and users sharing a conversation only.
    pub(crate) async fn presence_recipients(&self, user_id: Uuid) -> Result<Vec<Uuid>, AppError> {
        Ok(sqlx::query_scalar::<_, Uuid>(
            "SELECT DISTINCT recipient_id FROM ( \
                 SELECT $1::uuid AS recipient_id \
                 UNION \
                 SELECT shared.user_id FROM conversation_members AS mine \
                 INNER JOIN conversation_members AS shared \
                   ON shared.conversation_id = mine.conversation_id \
                 WHERE mine.user_id = $1 \
             ) AS recipients ORDER BY recipient_id",
        )
        .bind(user_id)
        .fetch_all(&self.pool)
        .await?)
    }

    /// Validates membership and returns all conversation members in one consistent query.
    pub(crate) async fn typing_recipients(
        &self,
        conversation_id: Uuid,
        actor_id: Uuid,
    ) -> Result<Vec<Uuid>, AppError> {
        let recipients = sqlx::query_scalar::<_, Uuid>(
            "SELECT member.user_id FROM conversation_members AS member \
             WHERE member.conversation_id = $1 AND EXISTS ( \
                 SELECT 1 FROM conversation_members AS actor \
                 WHERE actor.conversation_id = $1 AND actor.user_id = $2 \
             ) ORDER BY member.user_id",
        )
        .bind(conversation_id)
        .bind(actor_id)
        .fetch_all(&self.pool)
        .await?;
        if recipients.is_empty() {
            return Err(AppError::ConversationNotFound);
        }
        Ok(recipients)
    }

    /// Internal cleanup path for leases that were authorized before a membership changed.
    pub(crate) async fn member_ids(&self, conversation_id: Uuid) -> Result<Vec<Uuid>, AppError> {
        Ok(sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM conversation_members \
             WHERE conversation_id = $1 ORDER BY user_id",
        )
        .bind(conversation_id)
        .fetch_all(&self.pool)
        .await?)
    }

    pub(crate) async fn add_members(
        &self,
        conversation_id: Uuid,
        actor_id: Uuid,
        member_ids: &[Uuid],
    ) -> Result<(), AppError> {
        let mut transaction = self.pool.begin().await?;
        lock_group_for_management(&mut transaction, conversation_id, actor_id).await?;

        let user_count =
            sqlx::query_scalar::<_, i64>("SELECT COUNT(*) FROM users WHERE id = ANY($1)")
                .bind(member_ids)
                .fetch_one(&mut *transaction)
                .await?;
        if user_count.max(0) as usize != member_ids.len() {
            return Err(AppError::InvalidMembership);
        }
        let existing = sqlx::query_scalar::<_, Uuid>(
            "SELECT user_id FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = ANY($2) LIMIT 1",
        )
        .bind(conversation_id)
        .bind(member_ids)
        .fetch_optional(&mut *transaction)
        .await?;
        if existing.is_some() {
            return Err(AppError::MembershipConflict);
        }

        sqlx::query(
            "INSERT INTO conversation_members (conversation_id, user_id, role) \
             SELECT $1, member_id, 'member' FROM UNNEST($2::uuid[]) AS member_id",
        )
        .bind(conversation_id)
        .bind(member_ids)
        .execute(&mut *transaction)
        .await
        .map_err(map_membership_write_error)?;
        transaction.commit().await?;
        Ok(())
    }

    pub(crate) async fn remove_member(
        &self,
        conversation_id: Uuid,
        actor_id: Uuid,
        member_id: Uuid,
    ) -> Result<(), AppError> {
        let mut transaction = self.pool.begin().await?;
        lock_group_for_management(&mut transaction, conversation_id, actor_id).await?;
        let role = sqlx::query_scalar::<_, String>(
            "SELECT role FROM conversation_members \
             WHERE conversation_id = $1 AND user_id = $2 FOR UPDATE",
        )
        .bind(conversation_id)
        .bind(member_id)
        .fetch_optional(&mut *transaction)
        .await?
        .ok_or(AppError::InvalidMembership)?;
        if role == "owner" {
            return Err(AppError::InvalidConversationOperation);
        }
        sqlx::query("DELETE FROM conversation_members WHERE conversation_id = $1 AND user_id = $2")
            .bind(conversation_id)
            .bind(member_id)
            .execute(&mut *transaction)
            .await?;
        transaction.commit().await?;
        Ok(())
    }

    async fn load_responses(
        &self,
        user_id: Uuid,
        conversations: Vec<ConversationRecord>,
    ) -> Result<Vec<ConversationResponse>, AppError> {
        if conversations.is_empty() {
            return Ok(Vec::new());
        }
        let conversation_ids = conversations
            .iter()
            .map(|conversation| conversation.id)
            .collect::<Vec<_>>();
        let mut transaction = self.pool.begin().await?;
        sqlx::query("SET TRANSACTION ISOLATION LEVEL REPEATABLE READ READ ONLY")
            .execute(&mut *transaction)
            .await?;
        let members = sqlx::query_as::<_, ConversationMemberRecord>(
            "SELECT cm.conversation_id, u.id AS user_id, u.username, \
                    u.created_at AS user_created_at, cm.role, cm.joined_at \
             FROM conversation_members AS cm \
             INNER JOIN users AS u ON u.id = cm.user_id \
             WHERE cm.conversation_id = ANY($1) \
             ORDER BY cm.joined_at, u.username, u.id",
        )
        .bind(&conversation_ids)
        .fetch_all(&mut *transaction)
        .await?;
        let previews = sqlx::query_as::<_, MessageRecord>(
            "SELECT DISTINCT ON (m.conversation_id) \
                    m.id, m.sequence, m.conversation_id, m.sender_id, \
                    u.username AS sender_username, m.client_id, m.content, m.created_at, \
                    m.edited_at, m.deleted_at \
             FROM messages AS m INNER JOIN users AS u ON u.id = m.sender_id \
             WHERE m.conversation_id = ANY($1) AND m.deleted_at IS NULL \
             ORDER BY m.conversation_id, m.sequence DESC",
        )
        .bind(&conversation_ids)
        .fetch_all(&mut *transaction)
        .await?;
        let unread = sqlx::query_as::<_, (Uuid, i64)>(
            "SELECT cm.conversation_id, COUNT(m.id) AS unread_count \
             FROM conversation_members AS cm \
             INNER JOIN messages AS m \
               ON m.conversation_id = cm.conversation_id \
              AND m.sender_id <> cm.user_id AND m.deleted_at IS NULL \
             LEFT JOIN conversation_reads AS cr \
               ON cr.conversation_id = cm.conversation_id AND cr.user_id = cm.user_id \
             LEFT JOIN messages AS last_read ON last_read.id = cr.last_read_message_id \
             WHERE cm.conversation_id = ANY($1) AND cm.user_id = $2 \
               AND (cr.last_read_message_id IS NULL OR m.sequence > last_read.sequence) \
             GROUP BY cm.conversation_id",
        )
        .bind(&conversation_ids)
        .bind(user_id)
        .fetch_all(&mut *transaction)
        .await?;
        transaction.commit().await?;

        let mut members_by_conversation: HashMap<Uuid, Vec<ConversationMemberRecord>> =
            HashMap::new();
        for member in members {
            members_by_conversation
                .entry(member.conversation_id)
                .or_default()
                .push(member);
        }
        let mut previews_by_conversation: HashMap<Uuid, MessageRecord> = previews
            .into_iter()
            .map(|message| (message.conversation_id, message))
            .collect();
        let unread_by_conversation: HashMap<Uuid, i64> = unread.into_iter().collect();
        Ok(conversations
            .into_iter()
            .map(|conversation| {
                let members = members_by_conversation
                    .remove(&conversation.id)
                    .unwrap_or_default();
                let preview = previews_by_conversation
                    .remove(&conversation.id)
                    .map(Into::into);
                let unread_count = unread_by_conversation
                    .get(&conversation.id)
                    .copied()
                    .unwrap_or(0)
                    .max(0) as u64;
                conversation.into_response(members, preview, unread_count)
            })
            .collect())
    }
}

async fn lock_group_for_management(
    transaction: &mut Transaction<'_, Postgres>,
    conversation_id: Uuid,
    actor_id: Uuid,
) -> Result<(), AppError> {
    let conversation = sqlx::query_as::<_, ManagedConversation>(
        "SELECT c.kind, cm.role AS actor_role \
         FROM conversations AS c \
         LEFT JOIN conversation_members AS cm \
           ON cm.conversation_id = c.id AND cm.user_id = $2 \
         WHERE c.id = $1 \
         FOR UPDATE OF c",
    )
    .bind(conversation_id)
    .bind(actor_id)
    .fetch_optional(&mut **transaction)
    .await?
    .ok_or(AppError::ConversationNotFound)?;

    if conversation.actor_role.is_none() {
        return Err(AppError::ConversationNotFound);
    }
    if conversation.kind != "group" {
        return Err(AppError::InvalidConversationOperation);
    }
    if conversation.actor_role.as_deref() != Some("owner") {
        return Err(AppError::Forbidden);
    }
    Ok(())
}

fn map_membership_write_error(error: sqlx::Error) -> AppError {
    match &error {
        sqlx::Error::Database(database_error)
            if database_error.code().as_deref() == Some("23505") =>
        {
            AppError::MembershipConflict
        }
        sqlx::Error::Database(database_error)
            if database_error.code().as_deref() == Some("23503") =>
        {
            AppError::InvalidMembership
        }
        _ => AppError::Database(error),
    }
}
