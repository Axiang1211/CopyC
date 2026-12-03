//! 新裝置向已登入的裝置要加密金鑰（沒有綁 Google Drive 的帳號用）。電腦版與 Android 共用（#[path]）。
//!
//! 1. 新裝置產生一組 X25519 金鑰，把公鑰交給伺服器（請求）。兩台裝置都顯示由公鑰算出的 6 位數驗證碼。
//! 2. 已登入的裝置上使用者按「允許」：產生臨時金鑰，和新裝置的公鑰做 X25519，經 HKDF 得到包裝金鑰，
//!    用它加密帳號的金鑰，把「臨時公鑰＋密文」交給伺服器。
//! 3. 新裝置用自己的私鑰解開。伺服器只轉交，解不開；驗證碼確保核准的是同一把公鑰。

use super::crypto::Key;
use base64::{engine::general_purpose::STANDARD, Engine};
use hkdf::Hkdf;
use rand::rngs::OsRng;
use sha2::{Digest, Sha256};
use x25519_dalek::{PublicKey, StaticSecret};

const INFO: &[u8] = b"copyc-key-handover-v1";

/// 新裝置這次請求用的私鑰（只在記憶體裡，請求結束就丟掉）。
pub struct Request {
    secret: StaticSecret,
    /// 公鑰（標準 base64），送給伺服器
    pub public: String,
}

impl Request {
    pub fn new() -> Self {
        let secret = StaticSecret::random_from_rng(OsRng);
        let public = STANDARD.encode(PublicKey::from(&secret).as_bytes());
        Request { secret, public }
    }

    /// 解開核准方送來的金鑰。公鑰格式不對、內容被竄改都回傳 None。
    pub fn open(&self, grant_pub: &str, sealed: &str) -> Option<Key> {
        let theirs = public_key(grant_pub)?;
        let shared = self.secret.diffie_hellman(&theirs);
        if !shared.was_contributory() {
            return None;
        }
        let wrap = wrap_key(shared.as_bytes(), &self.public, grant_pub);
        let plain = wrap.open(&STANDARD.decode(sealed).ok()?)?;
        Some(Key(plain.try_into().ok()?))
    }
}

impl Default for Request {
    fn default() -> Self {
        Self::new()
    }
}

fn public_key(b64: &str) -> Option<PublicKey> {
    let bytes: [u8; 32] = STANDARD.decode(b64).ok()?.try_into().ok()?;
    Some(PublicKey::from(bytes))
}

fn wrap_key(shared: &[u8; 32], request_pub: &str, grant_pub: &str) -> Key {
    let info = [INFO, b":", request_pub.as_bytes(), b":", grant_pub.as_bytes()].concat();
    let mut out = [0u8; 32];
    Hkdf::<Sha256>::new(None, shared).expand(&info, &mut out).expect("32 bytes is a valid HKDF length");
    Key(out)
}

/// 已登入的裝置核准：用請求的公鑰加密帳號金鑰。回傳（臨時公鑰, 密文），都是標準 base64。
pub fn seal_for(request_pub: &str, key: &Key) -> Option<(String, String)> {
    let theirs = public_key(request_pub)?;
    let mine = StaticSecret::random_from_rng(OsRng);
    let grant_pub = STANDARD.encode(PublicKey::from(&mine).as_bytes());
    let shared = mine.diffie_hellman(&theirs);
    if !shared.was_contributory() {
        return None;
    }
    let wrap = wrap_key(shared.as_bytes(), request_pub, &grant_pub);
    Some((grant_pub, STANDARD.encode(wrap.seal(&key.0))))
}

/// 兩台裝置上顯示的 6 位數驗證碼（和伺服器 worker/account-core.js 的 verificationCode 相同算法）。
pub fn verification_code(request_pub: &str) -> String {
    let digest = Sha256::digest(format!("copyc-key-request-v1:{request_pub}").as_bytes());
    let n = u32::from_be_bytes([digest[0], digest[1], digest[2], digest[3]]);
    format!("{:06}", n % 1_000_000)
}

/// 金鑰指紋：SHA-256 的前 8 bytes（十六進位）。伺服器只記這個，用來判斷各裝置的金鑰是否一致。
pub fn key_id(key: &Key) -> String {
    Sha256::digest(key.0).iter().take(8).map(|b| format!("{b:02x}")).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_new_device_gets_the_same_key() {
        let key = Key::generate();
        let req = Request::new();
        let (grant_pub, sealed) = seal_for(&req.public, &key).unwrap();
        assert!(req.open(&grant_pub, &sealed) == Some(key.clone()));
        assert_eq!(key_id(&req.open(&grant_pub, &sealed).unwrap()), key_id(&key));
    }

    #[test]
    fn another_device_or_tampering_cannot_open_it() {
        let key = Key::generate();
        let req = Request::new();
        let other = Request::new();
        let (grant_pub, sealed) = seal_for(&req.public, &key).unwrap();
        assert!(other.open(&grant_pub, &sealed).is_none());
        let mut raw = STANDARD.decode(&sealed).unwrap();
        let last = raw.len() - 1;
        raw[last] ^= 1;
        assert!(req.open(&grant_pub, &STANDARD.encode(raw)).is_none());
        // 換掉核准方的公鑰（例如伺服器動手腳）也解不開
        let (fake_pub, _) = seal_for(&req.public, &Key::generate()).unwrap();
        assert!(req.open(&fake_pub, &sealed).is_none());
        // 全零公鑰（小子群攻擊）不接受
        let zero = STANDARD.encode([0u8; 32]);
        assert!(seal_for(&zero, &key).is_none());
        assert!(req.open(&zero, &sealed).is_none());
    }

    #[test]
    fn verification_code_matches_the_server() {
        // 與 tests/accounts.test.mjs 相同的公鑰與結果
        let public = STANDARD.encode([7u8; 32]);
        assert_eq!(verification_code(&public), "222755");
        assert_eq!(verification_code(&public).len(), 6);
    }

    #[test]
    fn key_id_is_sixteen_hex_chars() {
        let id = key_id(&Key([1u8; 32]));
        assert_eq!(id.len(), 16);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(id, key_id(&Key([2u8; 32])));
    }
}
