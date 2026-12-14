mod common;

use std::{
    env,
    net::{Ipv4Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};

use axum::{
    body::Body,
    extract::ConnectInfo,
    http::{header::AUTHORIZATION, Method, Request, StatusCode},
    Router,
};
use chat_server::{
    build_router,
    database::Database,
    models::{LoginRequest, RegisterRequest, UpdateMessageRequest},
    services,
    state::AppState,
};
use chat_shared::ConversationMessage;
use http_body_util::BodyExt;
use serde_json::{json, Value};
use sqlx::{postgres::PgPoolOptions, PgPool};
use tower::ServiceExt;
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery 1";

struct TestApp {
    state: Arc<AppState>,
    router: Router,
    pool: PgPool,
}

struct TestResponse {
    status: StatusCode,
    raw: String,
    json: Value,
}

struct TestUser {
    id: Uuid,
    token: String,
}

async fn setup() -> Option<TestApp> {
    dotenvy::dotenv().ok();
    let database_url = match env::var("TEST_DATABASE_URL").or_else(|_| env::var("DATABASE_URL")) {
        Ok(url) => url,
        Err(_) => {
            eprintln!("skipping message integration test: set DATABASE_URL or TEST_DATABASE_URL");
            return None;
        }
    };
    let pool = PgPoolOptions::new()
        .max_connections(12)
        .acquire_timeout(Duration::from_secs(2))
        .connect(&database_url)
        .await
        .expect("connect to message test database");
    let database = Database::from_pool(pool.clone());
    database.migrate().await.expect("run message migrations");
    let state = Arc::new(AppState::new(database, common::auth_config()).expect("message state"));
    let router = build_router(state.clone(), None);
    Some(TestApp {
        state,
        router,
        pool,
    })
}

async fn call(
    app: &TestApp,
    method: Method,
    uri: &str,
    body: Option<Value>,
    bearer: Option<&str>,
) -> TestResponse {
    let mut builder = Request::builder().method(method).uri(uri);
    if body.is_some() {
        builder = builder.header("content-type", "application/json");
    }
    if let Some(token) = bearer {
        builder = builder.header(AUTHORIZATION, format!("Bearer {token}"));
    }
    let mut request = builder
        .body(body.map_or_else(Body::empty, |body| Body::from(body.to_string())))
        .expect("build message test request");
    request
        .extensions_mut()
        .insert(ConnectInfo(SocketAddr::from((Ipv4Addr::LOCALHOST, 42_000))));
    let response = app
        .router
        .clone()
        .oneshot(request)
        .await
        .expect("message test response");
    let status = response.status();
    let bytes = response
        .into_body()
        .collect()
        .await
        .expect("read message response")
        .to_bytes();
    let raw = String::from_utf8(bytes.to_vec()).expect("UTF-8 message response");
    let json = if raw.is_empty() {
        Value::Null
    } else {
        serde_json::from_str(&raw).expect("JSON message response")
    };
    TestResponse { status, raw, json }
}

async fn create_user(app: &TestApp) -> TestUser {
    let unique = Uuid::new_v4().simple().to_string();
    let email = format!("messages_{}@example.com", &unique[..16]);
    let user = services::register(
        &app.state,
        RegisterRequest {
            username: format!("messages_{}", &unique[..12]),
            email: email.clone(),
            password: PASSWORD.to_owned(),
        }
        .normalized(),
    )
    .await
    .expect("register message user");
    let auth = services::login(
        &app.state,
        LoginRequest {
            email,
            password: PASSWORD.to_owned(),
        }
        .normalized(),
    )
    .await
    .expect("login message user");
    TestUser {
        id: user.id,
        token: auth.access_token,
    }
}

async fn direct_conversation(app: &TestApp, first: Uuid, second: Uuid) -> Uuid {
    services::create_direct_conversation(&app.state, first, second)
        .await
        .expect("create direct conversation")
        .conversation
        .id
}

async fn send(
    app: &TestApp,
    sender: Uuid,
    conversation_id: Uuid,
    content: &str,
) -> ConversationMessage {
    services::send_message(&app.state, sender, conversation_id, Uuid::new_v4(), content)
        .await
        .expect("persist message")
        .message
}

async fn details(app: &TestApp, user: &TestUser, conversation_id: Uuid) -> TestResponse {
    call(
        app,
        Method::GET,
        &format!("/api/conversations/{conversation_id}"),
        None,
        Some(&user.token),
    )
    .await
}

async fn mark_read(
    app: &TestApp,
    user: &TestUser,
    conversation_id: Uuid,
    message_id: Uuid,
) -> TestResponse {
    call(
        app,
        Method::POST,
        &format!("/api/conversations/{conversation_id}/read"),
        Some(json!({"message_id": message_id})),
        Some(&user.token),
    )
    .await
}

fn assert_same_timestamp(value: &Value, expected: chrono::DateTime<chrono::Utc>) {
    let actual = chrono::DateTime::parse_from_rfc3339(value.as_str().expect("timestamp"))
        .expect("RFC 3339 timestamp")
        .with_timezone(&chrono::Utc);
    assert_eq!(actual, expected);
}

fn sequences(response: &TestResponse) -> Vec<i64> {
    response.json["items"]
        .as_array()
        .expect("history items")
        .iter()
        .map(|message| message["sequence"].as_i64().expect("message sequence"))
        .collect()
}

#[tokio::test]
async fn history_is_member_only_keyset_paginated_and_reconnect_safe() {
    let Some(app) = setup().await else { return };
    let alice = create_user(&app).await;
    let bob = create_user(&app).await;
    let outsider = create_user(&app).await;
    let conversation_id = direct_conversation(&app, alice.id, bob.id).await;
    let mut messages = Vec::new();
    for index in 1..=5 {
        let sender = if index % 2 == 0 { bob.id } else { alice.id };
        messages.push(send(&app, sender, conversation_id, &format!("message {index}")).await);
    }

    // Sequence ordering remains deterministic even when every timestamp is identical.
    sqlx::query(
        "UPDATE messages SET created_at = '2026-01-01T00:00:00Z' WHERE conversation_id = $1",
    )
    .bind(conversation_id)
    .execute(&app.pool)
    .await
    .expect("equalize test timestamps");

    let history_uri = format!("/api/conversations/{conversation_id}/messages");
    let first = call(
        &app,
        Method::GET,
        &format!("{history_uri}?limit=2"),
        None,
        Some(&alice.token),
    )
    .await;
    assert_eq!(first.status, StatusCode::OK, "{}", first.raw);
    assert_eq!(
        sequences(&first),
        vec![messages[3].sequence, messages[4].sequence]
    );
    assert_eq!(first.json["has_more"], true);
    let cursor = first.json["next_cursor"].as_str().expect("older cursor");
    assert_eq!(cursor, messages[3].sequence.to_string());

    // A new message after the first page cannot shift or duplicate the older keyset pages.
    let sixth = send(&app, alice.id, conversation_id, "message 6").await;
    let second = call(
        &app,
        Method::GET,
        &format!("{history_uri}?limit=2&before={cursor}"),
        None,
        Some(&bob.token),
    )
    .await;
    assert_eq!(second.status, StatusCode::OK, "{}", second.raw);
    assert_eq!(
        sequences(&second),
        vec![messages[1].sequence, messages[2].sequence]
    );
    let third = call(
        &app,
        Method::GET,
        &format!(
            "{history_uri}?limit=2&before={}",
            second.json["next_cursor"].as_str().expect("next cursor")
        ),
        None,
        Some(&alice.token),
    )
    .await;
    assert_eq!(sequences(&third), vec![messages[0].sequence]);
    assert_eq!(third.json["has_more"], false);
    assert!(third.json["next_cursor"].is_null());

    let mut all_sequences = [sequences(&third), sequences(&second), sequences(&first)].concat();
    all_sequences.sort_unstable();
    let mut original_sequences = messages
        .iter()
        .map(|message| message.sequence)
        .collect::<Vec<_>>();
    original_sequences.sort_unstable();
    assert_eq!(all_sequences, original_sequences);
    let reconnected = call(
        &app,
        Method::GET,
        &format!("{history_uri}?limit=2"),
        None,
        Some(&bob.token),
    )
    .await;
    assert_eq!(
        sequences(&reconnected),
        vec![messages[4].sequence, sixth.sequence]
    );
    assert_eq!(reconnected.json["items"][1]["id"], sixth.id.to_string());

    let hidden = call(&app, Method::GET, &history_uri, None, Some(&outsider.token)).await;
    assert_eq!(hidden.status, StatusCode::NOT_FOUND);
    let unauthenticated = call(&app, Method::GET, &history_uri, None, None).await;
    assert_eq!(unauthenticated.status, StatusCode::UNAUTHORIZED);
    for suffix in [
        "?before=not-a-cursor",
        "?before=0",
        "?limit=0",
        "?limit=101",
    ] {
        let invalid = call(
            &app,
            Method::GET,
            &format!("{history_uri}{suffix}"),
            None,
            Some(&alice.token),
        )
        .await;
        assert!(
            invalid.status == StatusCode::BAD_REQUEST
                || invalid.status == StatusCode::UNPROCESSABLE_ENTITY,
            "{suffix}: {}",
            invalid.raw
        );
    }
    app.pool.close().await;
}

#[tokio::test]
async fn read_positions_unread_counts_and_previews_are_monotonic_and_consistent() {
    let Some(app) = setup().await else { return };
    let alice = create_user(&app).await;
    let bob = create_user(&app).await;
    let outsider = create_user(&app).await;
    let conversation_id = direct_conversation(&app, alice.id, bob.id).await;

    let empty = details(&app, &bob, conversation_id).await;
    assert_eq!(empty.status, StatusCode::OK);
    assert_eq!(empty.json["unread_count"], 0);
    assert!(empty.json["last_message"].is_null());

    let first = send(&app, alice.id, conversation_id, "first").await;
    let second = send(&app, alice.id, conversation_id, "second").await;
    let bob_message = send(&app, bob.id, conversation_id, "from bob").await;
    let bob_view = details(&app, &bob, conversation_id).await;
    assert_eq!(bob_view.json["unread_count"], 2);
    assert_eq!(
        bob_view.json["last_message"]["id"],
        bob_message.id.to_string()
    );
    let alice_view = details(&app, &alice, conversation_id).await;
    assert_eq!(
        alice_view.json["unread_count"], 1,
        "own messages are not unread"
    );

    let denied = mark_read(&app, &outsider, conversation_id, first.id).await;
    assert_eq!(denied.status, StatusCode::NOT_FOUND);
    let read_first = mark_read(&app, &bob, conversation_id, first.id).await;
    assert_eq!(read_first.status, StatusCode::OK, "{}", read_first.raw);
    assert_eq!(read_first.json["reader_id"], bob.id.to_string());
    assert_eq!(
        read_first.json["last_read_message_id"],
        first.id.to_string()
    );
    assert_eq!(
        details(&app, &bob, conversation_id).await.json["unread_count"],
        1
    );

    let read_second = mark_read(&app, &bob, conversation_id, second.id).await;
    assert_eq!(read_second.status, StatusCode::OK);
    let regressed = mark_read(&app, &bob, conversation_id, first.id).await;
    assert_eq!(regressed.status, StatusCode::OK);
    assert_eq!(
        regressed.json["last_read_message_id"],
        second.id.to_string()
    );
    assert_eq!(
        regressed.json["last_read_at"],
        read_second.json["last_read_at"]
    );
    assert_eq!(
        details(&app, &bob, conversation_id).await.json["unread_count"],
        0
    );
    let alice_receipt = mark_read(&app, &alice, conversation_id, bob_message.id).await;
    assert_eq!(alice_receipt.status, StatusCode::OK);
    assert_eq!(
        details(&app, &alice, conversation_id).await.json["unread_count"],
        0
    );

    let fourth = send(&app, alice.id, conversation_id, "fourth").await;
    let fifth = send(&app, alice.id, conversation_id, "fifth").await;
    assert_eq!(
        details(&app, &bob, conversation_id).await.json["unread_count"],
        2
    );
    let (older, newer) = tokio::join!(
        mark_read(&app, &bob, conversation_id, fourth.id),
        mark_read(&app, &bob, conversation_id, fifth.id),
    );
    assert_eq!(older.status, StatusCode::OK, "{}", older.raw);
    assert_eq!(newer.status, StatusCode::OK, "{}", newer.raw);
    let stored_marker = sqlx::query_scalar::<_, Uuid>(
        "SELECT last_read_message_id FROM conversation_reads \
         WHERE conversation_id = $1 AND user_id = $2",
    )
    .bind(conversation_id)
    .bind(bob.id)
    .fetch_one(&app.pool)
    .await
    .expect("load concurrent read marker");
    assert_eq!(stored_marker, fifth.id);
    assert_eq!(
        details(&app, &bob, conversation_id).await.json["unread_count"],
        0
    );

    // A message inserted concurrently after the target sequence remains unread.
    let (read_target, sixth) = tokio::join!(
        mark_read(&app, &bob, conversation_id, fifth.id),
        send(&app, alice.id, conversation_id, "sixth"),
    );
    assert_eq!(read_target.status, StatusCode::OK);
    assert!(sixth.sequence > fifth.sequence);
    assert_eq!(
        details(&app, &bob, conversation_id).await.json["unread_count"],
        1
    );

    services::delete_message(&app.state, alice.id, conversation_id, sixth.id)
        .await
        .expect("delete latest message");
    let after_delete = details(&app, &bob, conversation_id).await;
    assert_eq!(after_delete.json["unread_count"], 0);
    assert_eq!(
        after_delete.json["last_message"]["id"],
        fifth.id.to_string()
    );
    services::edit_message(
        &app.state,
        alice.id,
        conversation_id,
        fifth.id,
        UpdateMessageRequest {
            content: "edited preview".to_owned(),
        },
    )
    .await
    .expect("edit preview message");
    let after_edit = details(&app, &bob, conversation_id).await;
    assert_eq!(after_edit.json["last_message"]["content"], "edited preview");
    assert!(after_edit.json["last_message"]["edited_at"].is_string());

    let other_conversation = direct_conversation(&app, bob.id, outsider.id).await;
    let other_message = send(&app, outsider.id, other_conversation, "private").await;
    let wrong_conversation = mark_read(&app, &bob, conversation_id, other_message.id).await;
    assert_eq!(wrong_conversation.status, StatusCode::NOT_FOUND);
    app.pool.close().await;
}

#[tokio::test]
async fn editing_and_tombstone_deletion_are_author_only_and_preserve_identity() {
    let Some(app) = setup().await else { return };
    let alice = create_user(&app).await;
    let bob = create_user(&app).await;
    let outsider = create_user(&app).await;
    let conversation_id = direct_conversation(&app, alice.id, bob.id).await;
    let original = send(&app, alice.id, conversation_id, "original").await;
    let message_uri = format!(
        "/api/conversations/{conversation_id}/messages/{}",
        original.id
    );

    let nonauthor = call(
        &app,
        Method::PATCH,
        &message_uri,
        Some(json!({"content": "stolen edit"})),
        Some(&bob.token),
    )
    .await;
    assert_eq!(nonauthor.status, StatusCode::FORBIDDEN);
    let hidden = call(
        &app,
        Method::PATCH,
        &message_uri,
        Some(json!({"content": "outside edit"})),
        Some(&outsider.token),
    )
    .await;
    assert_eq!(hidden.status, StatusCode::NOT_FOUND);
    let invalid = call(
        &app,
        Method::PATCH,
        &message_uri,
        Some(json!({"content": "   "})),
        Some(&alice.token),
    )
    .await;
    assert_eq!(invalid.status, StatusCode::UNPROCESSABLE_ENTITY);

    let edited = call(
        &app,
        Method::PATCH,
        &message_uri,
        Some(json!({"content": "  edited safely  "})),
        Some(&alice.token),
    )
    .await;
    assert_eq!(edited.status, StatusCode::OK, "{}", edited.raw);
    assert_eq!(edited.json["content"], "edited safely");
    assert_eq!(edited.json["id"], original.id.to_string());
    assert_eq!(edited.json["sequence"], original.sequence);
    assert_eq!(edited.json["sender_id"], alice.id.to_string());
    assert_same_timestamp(&edited.json["created_at"], original.created_at);
    assert!(edited.json["edited_at"].is_string());
    assert!(edited.json["deleted_at"].is_null());

    let nonauthor_delete = call(&app, Method::DELETE, &message_uri, None, Some(&bob.token)).await;
    assert_eq!(nonauthor_delete.status, StatusCode::FORBIDDEN);
    let outsider_delete = call(
        &app,
        Method::DELETE,
        &message_uri,
        None,
        Some(&outsider.token),
    )
    .await;
    assert_eq!(outsider_delete.status, StatusCode::NOT_FOUND);
    let deleted = call(&app, Method::DELETE, &message_uri, None, Some(&alice.token)).await;
    assert_eq!(deleted.status, StatusCode::NO_CONTENT, "{}", deleted.raw);

    let history = call(
        &app,
        Method::GET,
        &format!("/api/conversations/{conversation_id}/messages"),
        None,
        Some(&bob.token),
    )
    .await;
    let tombstone = &history.json["items"][0];
    assert_eq!(tombstone["id"], original.id.to_string());
    assert_eq!(tombstone["content"], "");
    assert!(tombstone["deleted_at"].is_string());
    assert_same_timestamp(&tombstone["created_at"], original.created_at);
    assert_eq!(tombstone["sender_id"], alice.id.to_string());

    let stored = sqlx::query_as::<_, (String, Uuid, chrono::DateTime<chrono::Utc>)>(
        "SELECT content, sender_id, created_at FROM messages WHERE id = $1",
    )
    .bind(original.id)
    .fetch_one(&app.pool)
    .await
    .expect("load tombstone");
    assert_eq!(stored.0, "");
    assert_eq!(stored.1, alice.id);
    assert_eq!(stored.2, original.created_at);
    for method in [Method::PATCH, Method::DELETE] {
        let repeated = call(
            &app,
            method,
            &message_uri,
            Some(json!({"content": "edit deleted"})),
            Some(&alice.token),
        )
        .await;
        assert_eq!(repeated.status, StatusCode::NOT_FOUND);
    }

    for index in [
        "messages_sequence_unique",
        "messages_conversation_history_idx",
        "messages_conversation_live_history_idx",
        "conversation_reads_user_conversation_idx",
    ] {
        let present = sqlx::query_scalar::<_, bool>(
            "SELECT EXISTS (SELECT 1 FROM pg_indexes WHERE indexname = $1)",
        )
        .bind(index)
        .fetch_one(&app.pool)
        .await
        .expect("check message index");
        assert!(present, "missing index {index}");
    }
    app.pool.close().await;
}
