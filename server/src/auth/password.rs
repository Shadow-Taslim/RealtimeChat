use argon2::{
    password_hash::{rand_core::OsRng, PasswordHash, PasswordHasher, PasswordVerifier, SaltString},
    Argon2,
};
use uuid::Uuid;

use crate::error::AppError;

pub async fn hash(password: String) -> Result<String, AppError> {
    tokio::task::spawn_blocking(move || hash_sync(&password))
        .await
        .map_err(AppError::PasswordTask)?
}

pub async fn verify(password: String, password_hash: String) -> Result<bool, AppError> {
    tokio::task::spawn_blocking(move || verify_sync(&password, &password_hash))
        .await
        .map_err(AppError::PasswordTask)?
}

pub fn dummy_hash() -> Result<String, AppError> {
    // This value is generated at startup and used only to equalize unknown-account login work.
    hash_sync(&format!("not-a-user-password-{}", Uuid::new_v4()))
}

fn hash_sync(password: &str) -> Result<String, AppError> {
    let salt = SaltString::generate(&mut OsRng);
    Ok(Argon2::default()
        .hash_password(password.as_bytes(), &salt)?
        .to_string())
}

fn verify_sync(password: &str, password_hash: &str) -> Result<bool, AppError> {
    let parsed_hash = PasswordHash::new(password_hash)?;
    match Argon2::default().verify_password(password.as_bytes(), &parsed_hash) {
        Ok(()) => Ok(true),
        Err(argon2::password_hash::Error::Password) => Ok(false),
        Err(error) => Err(AppError::PasswordHash(error)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn hashes_and_verifies_without_storing_plaintext() {
        let password = "correct horse battery 1".to_owned();
        let hash = hash(password.clone()).await.expect("hash password");

        assert_ne!(hash, password);
        assert!(hash.starts_with("$argon2id$"));
        assert!(verify(password.clone(), hash.clone())
            .await
            .expect("verify"));
        assert!(!verify("wrong password 1".to_owned(), hash)
            .await
            .expect("verify wrong password"));
    }
}
