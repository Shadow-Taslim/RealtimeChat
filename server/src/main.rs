use std::sync::Arc;

use chat_server::{
    build_router, config::Config, database::Database, error::AppError, state::AppState,
};
use tracing::{error, info};
use tracing_subscriber::{layer::SubscriberExt, util::SubscriberInitExt, EnvFilter};

#[tokio::main]
async fn main() {
    if let Err(error) = load_environment() {
        eprintln!("RustChat configuration error: {error}");
        std::process::exit(1);
    }
    init_tracing();

    if let Err(error) = run().await {
        error!(error = %error, "RustChat server stopped");
        eprintln!("RustChat startup/runtime error: {error}");
        std::process::exit(1);
    }
}

fn load_environment() -> Result<(), AppError> {
    match dotenvy::dotenv() {
        Ok(_) => Ok(()),
        Err(dotenvy::Error::Io(error)) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(AppError::Environment(error)),
    }
}

async fn run() -> Result<(), AppError> {
    let config = Config::from_env()?;
    let database = Database::connect(&config).await?;
    database.migrate().await?;
    info!("database connected and migrations applied");

    let state = Arc::new(AppState::new(database, config.auth.clone())?);
    let app = build_router(state.clone(), Some(config.static_dir));
    let address = config.socket_addr;

    let listener = tokio::net::TcpListener::bind(address)
        .await
        .map_err(|source| AppError::Bind { address, source })?;

    info!(%address, "RustChat server listening");
    let result = axum::serve(
        listener,
        app.into_make_service_with_connect_info::<std::net::SocketAddr>(),
    )
    .await
    .map_err(AppError::Server);

    state.database().close().await;
    result
}

fn init_tracing() {
    let filter = EnvFilter::try_from_default_env()
        .unwrap_or_else(|_| EnvFilter::new("chat_server=info,tower_http=info"));

    tracing_subscriber::registry()
        .with(filter)
        .with(tracing_subscriber::fmt::layer())
        .init();
}
