mod common;

use std::{env, sync::Arc, time::Duration};

use axum::http::{header::AUTHORIZATION, HeaderValue};
use chat_server::{
    build_router,
    database::Database,
    models::{LoginRequest, RegisterRequest, UpdateMessageRequest},
    services,
    state::AppState,
};
use chat_shared::{ClientEvent, ServerEvent};
use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use sqlx::{postgres::PgPoolOptions, PgPool};
use tokio::{net::TcpListener, time::timeout};
use tokio_tungstenite::{
    connect_async,
    tungstenite::{client::IntoClientRequest, Message as WsMessage},
    MaybeTlsStream, WebSocketStream,
};
use uuid::Uuid;

const PASSWORD: &str = "correct horse battery 1";
type TestSocket = WebSocketStream<MaybeTlsStream<tokio::net::TcpStream>>;

struct TestContext {
    state: Arc<AppState>,
    pool: PgPool,
    url: String,
}

struct TestUser {
    id: Uuid,
    token: String,
}

async fn spawn_test_server(state: Arc<AppState>) -> String {
    let app = build_router(state, None);
    let listener = TcpListener::bind("127.0.0.1:0")
        .await
        .expect("bind ephemeral port");
    let address = listener.local_addr().expect("local address");
    tokio::spawn(async move {
        axum::serve(listener, app).await.expect("serve test app");
    });
    format!("ws://{address}/ws")
}

async fn setup() -> Option<TestContext> {
    dotenvy::dotenv().ok();
    let database_url = match env::var("TEST_DATABASE_URL").or_else(|_| env::var("DATABASE_URL")) {
        Ok(url) => url,
        Err(_) => {
            eprintln!("skipping WebSocket integration test: set DATABASE_URL or TEST_DATABASE_URL");
            return None;
        }
    };
    let pool = PgPoolOptions::new()
        .max_connections(8)
        .acquire_timeout(Duration::from_secs(2))
        .connect(&database_url)
        .await
        .expect("connect to WebSocket test database");
    let database = Database::from_pool(pool.clone());
    database.migrate().await.expect("run WebSocket migrations");
    let state = Arc::new(AppState::new(database, common::auth_config()).expect("test app state"));
    let url = spawn_test_server(state.clone()).await;
    Some(TestContext { state, pool, url })
}

async fn create_user(state: &AppState) -> TestUser {
    let unique = Uuid::new_v4().simple().to_string();
    let email = format!("ws_{}@example.com", &unique[..16]);
    let user = services::register(
        state,
        RegisterRequest {
            username: format!("ws_{}", &unique[..12]),
            email: email.clone(),
            password: PASSWORD.to_string(),
        }
        .normalized(),
    )
    .await
    .expect("register WebSocket user");
    let auth = services::login(
        state,
        LoginRequest {
            email: email.clone(),
            password: PASSWORD.to_string(),
        }
        .normalized(),
    )
    .await
    .expect("login WebSocket user");
    TestUser {
        id: user.id,
        token: auth.access_token,
    }
}

async fn direct_conversation(state: &AppState, first: Uuid, second: Uuid) -> Uuid {
    services::create_direct_conversation(state, first, second)
        .await
        .expect("create direct conversation")
        .conversation
        .id
}

async fn connect(url: &str, token: &str) -> TestSocket {
    let mut request = url.into_client_request().expect("WebSocket request");
    request.headers_mut().insert(
        AUTHORIZATION,
        HeaderValue::from_str(&format!("Bearer {token}")).expect("authorization header"),
    );
    let (mut socket, response) = connect_async(request)
        .await
        .expect("authenticated WebSocket");
    assert_eq!(response.status(), 101);
    match receive_event(&mut socket).await {
        ServerEvent::Ready { .. } => socket,
        other => panic!("expected ready event, got {other:?}"),
    }
}

async fn connect_with_query_token(url: &str, token: &str) -> TestSocket {
    let (mut socket, response) = connect_async(format!("{url}?access_token={token}"))
        .await
        .expect("query-authenticated WebSocket");
    assert_eq!(response.status(), 101);
    match receive_event(&mut socket).await {
        ServerEvent::Ready { .. } => socket,
        other => panic!("expected ready event, got {other:?}"),
    }
}

async fn send_event(socket: &mut TestSocket, event: ClientEvent) {
    let json = serde_json::to_string(&event).expect("serialize client event");
    socket
        .send(WsMessage::Text(json.into()))
        .await
        .expect("send client event");
}

async fn receive_event(socket: &mut TestSocket) -> ServerEvent {
    timeout(Duration::from_secs(5), async {
        while let Some(frame) = socket.next().await {
            match frame.expect("read WebSocket frame") {
                WsMessage::Text(text) => {
                    return serde_json::from_str(text.as_str()).expect("deserialize server event");
                }
                WsMessage::Ping(_) | WsMessage::Pong(_) => {}
                WsMessage::Close(_) => panic!("WebSocket closed unexpectedly"),
                _ => {}
            }
        }
        panic!("WebSocket stream ended unexpectedly");
    })
    .await
    .expect("timed out waiting for server event")
}

async fn expect_no_event(socket: &mut TestSocket) {
    let result = timeout(Duration::from_millis(250), socket.next()).await;
    assert!(
        result.is_err(),
        "unexpected unauthorized/duplicate event: {result:?}"
    );
}

fn assert_error(event: ServerEvent, expected_code: &str) {
    match event {
        ServerEvent::Error { code, .. } => assert_eq!(code, expected_code),
        other => panic!("expected {expected_code} error, got {other:?}"),
    }
}

#[tokio::test]
async fn websocket_rejects_missing_and_invalid_authentication() {
    let url = spawn_test_server(common::app_state()).await;
    connect_async(&url)
        .await
        .expect_err("missing token must reject upgrade");
    connect_async(format!("{url}?access_token=not-a-valid-jwt"))
        .await
        .expect_err("invalid token must reject upgrade");
}

#[tokio::test]
async fn members_exchange_persistent_messages_and_nonmembers_are_isolated() {
    let Some(context) = setup().await else {
        return;
    };
    let alice = create_user(&context.state).await;
    let bob = create_user(&context.state).await;
    let carol = create_user(&context.state).await;
    let conversation_id = direct_conversation(&context.state, alice.id, bob.id).await;

    let mut alice_socket = connect(&context.url, &alice.token).await;
    let mut bob_socket = connect(&context.url, &bob.token).await;
    let mut carol_socket = connect(&context.url, &carol.token).await;

    let alice_client_id = Uuid::new_v4();
    let alice_send = ClientEvent::MessageSend {
        conversation_id,
        client_id: alice_client_id,
        content: "  Hello Bob  ".to_string(),
    };
    send_event(&mut alice_socket, alice_send.clone()).await;

    let persisted_id = match receive_event(&mut alice_socket).await {
        ServerEvent::MessageAck { client_id, message } => {
            assert_eq!(client_id, alice_client_id);
            assert_eq!(message.content, "Hello Bob");
            assert_eq!(message.sender_id, alice.id);
            message.id
        }
        other => panic!("expected Alice acknowledgement, got {other:?}"),
    };
    match receive_event(&mut alice_socket).await {
        ServerEvent::MessageNew { message } => assert_eq!(message.id, persisted_id),
        other => panic!("expected Alice message.new, got {other:?}"),
    }
    match receive_event(&mut bob_socket).await {
        ServerEvent::MessageNew { message } => {
            assert_eq!(message.id, persisted_id);
            assert_eq!(message.content, "Hello Bob");
        }
        other => panic!("expected Bob message.new, got {other:?}"),
    }
    expect_no_event(&mut carol_socket).await;

    let bob_client_id = Uuid::new_v4();
    send_event(
        &mut bob_socket,
        ClientEvent::MessageSend {
            conversation_id,
            client_id: bob_client_id,
            content: "Hello Alice".to_string(),
        },
    )
    .await;
    assert!(matches!(
        receive_event(&mut bob_socket).await,
        ServerEvent::MessageAck { .. }
    ));
    assert!(matches!(
        receive_event(&mut bob_socket).await,
        ServerEvent::MessageNew { .. }
    ));
    match receive_event(&mut alice_socket).await {
        ServerEvent::MessageNew { message } => {
            assert_eq!(message.sender_id, bob.id);
            assert_eq!(message.content, "Hello Alice");
        }
        other => panic!("expected Bob's reply, got {other:?}"),
    }

    // A reconnect retry uses the same client ID: acknowledge the original row, but do not rebroadcast.
    send_event(&mut alice_socket, alice_send).await;
    match receive_event(&mut alice_socket).await {
        ServerEvent::MessageAck { message, .. } => assert_eq!(message.id, persisted_id),
        other => panic!("expected idempotent retry acknowledgement, got {other:?}"),
    }
    expect_no_event(&mut alice_socket).await;
    expect_no_event(&mut bob_socket).await;

    send_event(
        &mut alice_socket,
        ClientEvent::MessageSend {
            conversation_id,
            client_id: alice_client_id,
            content: "different payload".to_string(),
        },
    )
    .await;
    assert_error(receive_event(&mut alice_socket).await, "message_conflict");

    send_event(
        &mut carol_socket,
        ClientEvent::MessageSend {
            conversation_id,
            client_id: Uuid::new_v4(),
            content: "unauthorized".to_string(),
        },
    )
    .await;
    assert_error(
        receive_event(&mut carol_socket).await,
        "conversation_not_found",
    );
    expect_no_event(&mut alice_socket).await;
    expect_no_event(&mut bob_socket).await;

    let messages = sqlx::query_as::<_, (Uuid, String)>(
        "SELECT id, content FROM messages WHERE conversation_id = $1 ORDER BY created_at, id",
    )
    .bind(conversation_id)
    .fetch_all(&context.pool)
    .await
    .expect("load persisted messages");
    assert_eq!(messages.len(), 2);
    assert_eq!(messages[0].0, persisted_id);
    assert_eq!(messages[0].1, "Hello Bob");
    assert_eq!(messages[1].1, "Hello Alice");
}

#[tokio::test]
async fn invalid_events_heartbeat_reconnect_and_disconnect_cleanup_are_safe() {
    let Some(context) = setup().await else {
        return;
    };
    let user = create_user(&context.state).await;
    let mut socket = connect_with_query_token(&context.url, &user.token).await;

    socket
        .send(WsMessage::Text("{not-json".into()))
        .await
        .expect("send malformed JSON");
    assert_error(receive_event(&mut socket).await, "invalid_json");

    socket
        .send(WsMessage::Text(
            json!({"type": "message.unknown"}).to_string().into(),
        ))
        .await
        .expect("send unknown event");
    assert_error(receive_event(&mut socket).await, "invalid_event");

    socket
        .send(WsMessage::Binary(vec![1, 2, 3].into()))
        .await
        .expect("send unsupported binary frame");
    assert_error(receive_event(&mut socket).await, "unsupported_frame");

    send_event(
        &mut socket,
        ClientEvent::MessageSend {
            conversation_id: Uuid::new_v4(),
            client_id: Uuid::new_v4(),
            content: "   ".to_string(),
        },
    )
    .await;
    assert_error(receive_event(&mut socket).await, "validation_failed");

    send_event(
        &mut socket,
        ClientEvent::Ping {
            nonce: Some("application-heartbeat".to_string()),
        },
    )
    .await;
    match receive_event(&mut socket).await {
        ServerEvent::Pong { nonce } => {
            assert_eq!(nonce.as_deref(), Some("application-heartbeat"));
        }
        other => panic!("expected application pong, got {other:?}"),
    }

    socket
        .send(WsMessage::Ping(vec![7, 8, 9].into()))
        .await
        .expect("send protocol ping");
    let protocol_pong = timeout(Duration::from_secs(2), async {
        while let Some(frame) = socket.next().await {
            if let WsMessage::Pong(payload) = frame.expect("read protocol pong") {
                return payload;
            }
        }
        panic!("stream ended before protocol pong");
    })
    .await
    .expect("protocol pong timeout");
    assert_eq!(protocol_pong.as_ref(), &[7, 8, 9]);

    let mut second_socket = connect(&context.url, &user.token).await;
    assert_eq!(context.state.active_connection_count(user.id).await, 2);
    drop(socket);
    timeout(Duration::from_secs(2), async {
        loop {
            if context.state.active_connection_count(user.id).await == 1 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("first stale connection was not removed");

    // The surviving authenticated session remains usable after the other socket disconnects.
    send_event(&mut second_socket, ClientEvent::Ping { nonce: None }).await;
    assert!(matches!(
        receive_event(&mut second_socket).await,
        ServerEvent::Pong { .. }
    ));
    drop(second_socket);
    timeout(Duration::from_secs(2), async {
        loop {
            if context.state.active_connection_count(user.id).await == 0 {
                break;
            }
            tokio::time::sleep(Duration::from_millis(20)).await;
        }
    })
    .await
    .expect("last stale connection was not removed");
}

#[tokio::test]
async fn edits_deletions_and_read_receipts_are_member_scoped_realtime_events() {
    let Some(context) = setup().await else {
        return;
    };
    let alice = create_user(&context.state).await;
    let bob = create_user(&context.state).await;
    let carol = create_user(&context.state).await;
    let conversation_id = direct_conversation(&context.state, alice.id, bob.id).await;
    let mut alice_socket = connect(&context.url, &alice.token).await;
    let mut bob_socket = connect(&context.url, &bob.token).await;
    let mut carol_socket = connect(&context.url, &carol.token).await;

    let client_id = Uuid::new_v4();
    send_event(
        &mut alice_socket,
        ClientEvent::MessageSend {
            conversation_id,
            client_id,
            content: "realtime original".to_owned(),
        },
    )
    .await;
    let message = match receive_event(&mut alice_socket).await {
        ServerEvent::MessageAck { message, .. } => message,
        other => panic!("expected send acknowledgement, got {other:?}"),
    };
    assert!(matches!(
        receive_event(&mut alice_socket).await,
        ServerEvent::MessageNew { .. }
    ));
    assert!(matches!(
        receive_event(&mut bob_socket).await,
        ServerEvent::MessageNew { .. }
    ));

    let mutation = services::edit_message(
        &context.state,
        alice.id,
        conversation_id,
        message.id,
        UpdateMessageRequest {
            content: "realtime edited".to_owned(),
        },
    )
    .await
    .expect("edit over application service");
    assert!(mutation.changed);
    for socket in [&mut alice_socket, &mut bob_socket] {
        match receive_event(socket).await {
            ServerEvent::MessageUpdated { message: updated } => {
                assert_eq!(updated.id, message.id);
                assert_eq!(updated.sequence, message.sequence);
                assert_eq!(updated.content, "realtime edited");
                assert!(updated.edited_at.is_some());
            }
            other => panic!("expected message.updated, got {other:?}"),
        }
    }
    expect_no_event(&mut carol_socket).await;

    let unchanged = services::edit_message(
        &context.state,
        alice.id,
        conversation_id,
        message.id,
        UpdateMessageRequest {
            content: "realtime edited".to_owned(),
        },
    )
    .await
    .expect("idempotent edit");
    assert!(!unchanged.changed);
    expect_no_event(&mut alice_socket).await;
    expect_no_event(&mut bob_socket).await;

    let deleted = services::delete_message(&context.state, alice.id, conversation_id, message.id)
        .await
        .expect("delete over application service");
    for socket in [&mut alice_socket, &mut bob_socket] {
        match receive_event(socket).await {
            ServerEvent::MessageDeleted {
                conversation_id: event_conversation,
                message_id,
                deleted_at,
            } => {
                assert_eq!(event_conversation, conversation_id);
                assert_eq!(message_id, message.id);
                assert_eq!(deleted_at, deleted.deleted_at);
            }
            other => panic!("expected message.deleted, got {other:?}"),
        }
    }
    expect_no_event(&mut carol_socket).await;

    let second_client_id = Uuid::new_v4();
    send_event(
        &mut alice_socket,
        ClientEvent::MessageSend {
            conversation_id,
            client_id: second_client_id,
            content: "read me".to_owned(),
        },
    )
    .await;
    let second = match receive_event(&mut alice_socket).await {
        ServerEvent::MessageAck { message, .. } => message,
        other => panic!("expected second acknowledgement, got {other:?}"),
    };
    assert!(matches!(
        receive_event(&mut alice_socket).await,
        ServerEvent::MessageNew { .. }
    ));
    assert!(matches!(
        receive_event(&mut bob_socket).await,
        ServerEvent::MessageNew { .. }
    ));

    send_event(
        &mut bob_socket,
        ClientEvent::MessageRead {
            conversation_id,
            message_id: second.id,
        },
    )
    .await;
    for socket in [&mut alice_socket, &mut bob_socket] {
        match receive_event(socket).await {
            ServerEvent::MessageRead { receipt } => {
                assert_eq!(receipt.conversation_id, conversation_id);
                assert_eq!(receipt.reader_id, bob.id);
                assert_eq!(receipt.last_read_message_id, second.id);
            }
            other => panic!("expected message.read, got {other:?}"),
        }
    }
    expect_no_event(&mut carol_socket).await;

    // A repeated receipt is acknowledged only on the requester and is not rebroadcast.
    send_event(
        &mut bob_socket,
        ClientEvent::MessageRead {
            conversation_id,
            message_id: second.id,
        },
    )
    .await;
    assert!(matches!(
        receive_event(&mut bob_socket).await,
        ServerEvent::MessageRead { .. }
    ));
    expect_no_event(&mut alice_socket).await;

    send_event(
        &mut carol_socket,
        ClientEvent::MessageRead {
            conversation_id,
            message_id: second.id,
        },
    )
    .await;
    assert_error(
        receive_event(&mut carol_socket).await,
        "conversation_not_found",
    );
    expect_no_event(&mut alice_socket).await;
    expect_no_event(&mut bob_socket).await;
}
