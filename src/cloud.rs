//! Enabot cloud client (the same HTTP API the EBO HOME app uses).
//!
//! Protocol notes come from the MIT-licensed Home Assistant add-on
//! <https://github.com/Playcolors-co/ha-enabot> (`ebo_cloud.py`, `ebo_sign.py`):
//!
//! * every request carries an `x-ebo-sign` header:
//!   `base64(HMAC_SHA256(sign_key, METHOD&PATH&QUERY&x-ebo-app-type=2&x-ebo-sign-nonce=N&x-ebo-sign-timestamp=TS&x-ebo-sign-version=2&[sha256hex(body)]))`
//! * the login body is AES-128-GCM encrypted with `payload_key` (16-byte IV, prepended).
//! * auth is a `sessionid` cookie returned by login.
//!
//! The two keys are NOT shipped. The user extracts them from their own copy of the app.

use aes_gcm::aead::{Aead, KeyInit};
use aes_gcm::aes::Aes128;
use aes_gcm::{AesGcm, Nonce};
use anyhow::{anyhow, bail, Context, Result};
use base64::engine::general_purpose::STANDARD as B64;
use base64::Engine;
use hmac::{Hmac, Mac};
use rand::{distributions::Alphanumeric, Rng, RngCore};
use serde::Serialize;
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::time::{SystemTime, UNIX_EPOCH};

/// AES-128-GCM with a 16-byte nonce (what the app uses, not the usual 12).
type Aes128Gcm16 = AesGcm<Aes128, aes_gcm::aead::consts::U16>;

const APP_TYPE: &str = "2";

pub struct Keys {
    pub payload_key: String,
    pub sign_key: String,
}

pub struct Cloud {
    http: reqwest::Client,
    host: String,
    keys: Keys,
    sessionid: Option<String>,
}

#[derive(Serialize)]
struct LoginPayload<'a> {
    app_token: &'a str,
    app_kind: &'a str,
    language: &'a str,
    device_id: &'a str,
    account: &'a str,
    password: &'a str,
    login_region: &'a str,
}

impl Cloud {
    pub fn new(host: &str, keys: Keys) -> Result<Self> {
        if keys.payload_key.len() != 16 {
            bail!(
                "payload_key must be exactly 16 characters (it is {})",
                keys.payload_key.len()
            );
        }
        if keys.sign_key.is_empty() {
            bail!("sign_key is empty");
        }
        let http = reqwest::Client::builder()
            .user_agent("okhttp/4.12.0")
            .timeout(std::time::Duration::from_secs(15))
            .build()?;
        Ok(Self {
            http,
            host: host.trim().to_string(),
            keys,
            sessionid: None,
        })
    }

    fn sign_headers(
        &self,
        method: &str,
        path: &str,
        query: &str,
        body: &[u8],
    ) -> Vec<(String, String)> {
        let ts = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .unwrap()
            .as_secs()
            .to_string();
        let nonce: String = rand::thread_rng()
            .sample_iter(&Alphanumeric)
            .take(8)
            .map(char::from)
            .collect();
        sign_with(&self.keys.sign_key, method, path, query, body, &ts, &nonce)
    }
}

fn sign_with(
    sign_key: &str,
    method: &str,
    path: &str,
    query: &str,
    body: &[u8],
    ts: &str,
    nonce: &str,
) -> Vec<(String, String)> {
    let (ts, nonce) = (ts.to_string(), nonce.to_string());
    let mut canonical = format!(
            "{method}&{path}&{query}&x-ebo-app-type={APP_TYPE}&x-ebo-sign-nonce={nonce}&x-ebo-sign-timestamp={ts}&x-ebo-sign-version=2&"
        );
    if !body.is_empty() {
        canonical.push_str(&hex::encode(Sha256::digest(body)));
    }
    let mut mac = <Hmac<Sha256> as Mac>::new_from_slice(sign_key.as_bytes()).expect("hmac key");
    mac.update(canonical.as_bytes());
    let sig = B64.encode(mac.finalize().into_bytes());
    vec![
        ("x-ebo-sign".into(), sig),
        ("x-ebo-sign-nonce".into(), nonce),
        ("x-ebo-sign-timestamp".into(), ts),
        ("x-ebo-sign-version".into(), "2".into()),
        ("x-ebo-app-type".into(), APP_TYPE.into()),
        ("x-platform".into(), "Android".into()),
    ]
}

impl Cloud {
    fn cipher(&self) -> Aes128Gcm16 {
        Aes128Gcm16::new_from_slice(self.keys.payload_key.as_bytes()).expect("16-byte key")
    }

    fn encrypt(&self, plain: &[u8]) -> Result<String> {
        let mut iv = [0u8; 16];
        rand::thread_rng().fill_bytes(&mut iv);
        let ct = self
            .cipher()
            .encrypt(Nonce::<aes_gcm::aead::consts::U16>::from_slice(&iv), plain)
            .map_err(|_| anyhow!("encrypt failed"))?;
        let mut out = iv.to_vec();
        out.extend(ct);
        Ok(B64.encode(out))
    }

    fn decrypt(&self, b64: &str) -> Result<Value> {
        let raw = B64.decode(b64.trim()).context("bad base64 in response")?;
        if raw.len() < 32 {
            bail!("encrypted response too short");
        }
        let pt = self
            .cipher()
            .decrypt(
                Nonce::<aes_gcm::aead::consts::U16>::from_slice(&raw[..16]),
                &raw[16..],
            )
            .map_err(|_| anyhow!("could not decrypt the login reply - check payload_key"))?;
        Ok(serde_json::from_slice(&pt)?)
    }

    async fn req(&mut self, method: &str, path: &str, body: Option<&Value>) -> Result<Value> {
        let body_bytes = match body {
            Some(b) => serde_json::to_vec(b)?,
            None => Vec::new(),
        };
        let url = format!("https://{}{}", self.host, path);
        let m = reqwest::Method::from_bytes(method.as_bytes())?;
        let mut rb = self.http.request(m, &url);
        for (k, v) in self.sign_headers(method, path, "", &body_bytes) {
            rb = rb.header(k, v);
        }
        if let Some(sid) = &self.sessionid {
            rb = rb.header("Cookie", format!("sessionid={sid}"));
        }
        if !body_bytes.is_empty() {
            rb = rb
                .header("Content-Type", "application/json;charset=utf-8")
                .body(body_bytes);
        }
        let resp = rb
            .send()
            .await
            .with_context(|| format!("request to {url} failed"))?;
        for c in resp.headers().get_all("set-cookie") {
            if let Ok(s) = c.to_str() {
                if let Some(rest) = s.strip_prefix("sessionid=") {
                    let v = rest.split(';').next().unwrap_or("").to_string();
                    if !v.is_empty() {
                        self.sessionid = Some(v);
                    }
                }
            }
        }
        let status = resp.status();
        let text = resp.text().await?;
        serde_json::from_str(&text).with_context(|| {
            format!(
                "server replied {status} with non-JSON: {}",
                text.chars().take(200).collect::<String>()
            )
        })
    }

    /// Email + password login. Returns the decrypted reply.
    pub async fn login(
        &mut self,
        email: &str,
        password: &str,
        region: &str,
        device_id: &str,
    ) -> Result<Value> {
        let payload = LoginPayload {
            app_token: "",
            app_kind: "Android",
            language: "en",
            device_id,
            account: email,
            password,
            login_region: region,
        };
        let data = self.encrypt(&serde_json::to_vec(&payload)?)?;
        let body = json!({ "app_type": 2, "data": data, "e_ver": "1.0" });
        let mut out = self.req("POST", "/api/v2/users/login", Some(&body)).await?;
        if let Some(enc) = out.get("data").and_then(|d| d.as_str()).map(str::to_owned) {
            out = self.decrypt(&enc)?;
        }
        let code = out.get("code").and_then(|c| c.as_i64()).unwrap_or(0);
        if code != 200 {
            let msg = out
                .get("msg")
                .and_then(|m| m.as_str())
                .unwrap_or("unknown error");
            bail!("login refused (code {code}): {msg}");
        }
        if self.sessionid.is_none() {
            bail!("login said OK but sent no session cookie");
        }
        Ok(out)
    }

    pub async fn robots(&mut self) -> Result<Value> {
        self.req("GET", "/api/v1/ebox/robots/robot", None).await
    }

    pub async fn robot_session(&mut self, robot_id: i64) -> Result<Value> {
        self.req(
            "POST",
            "/api/v1/ebox/robots/session",
            Some(&json!({ "robot_id": robot_id })),
        )
        .await
    }
}

pub fn new_device_id() -> String {
    let mut b = [0u8; 16];
    rand::thread_rng().fill_bytes(&mut b);
    format!(
        "Android{}",
        base64::engine::general_purpose::URL_SAFE_NO_PAD.encode(b)
    )
}

#[cfg(test)]
mod tests {
    use super::*;

    // Reference values computed with the HA add-on's Python code (ebo_sign.py / ebo_cloud.py)
    // using FAKE keys.
    const FAKE_SIGN: &str = "fake-sign-key-16";
    const FAKE_PAYLOAD: &str = "fake-payload-k16";

    #[test]
    fn signature_matches_python() {
        let body = br#"{"robot_id":42}"#;
        let h = sign_with(
            FAKE_SIGN,
            "POST",
            "/api/v1/ebox/robots/session",
            "",
            body,
            "1700000000",
            "EXAMPLE1",
        );
        assert_eq!(h[0].1, "C0dlVQRjr0DmNbF94UBg39dkmJDMdm8z9YB2eV6q++A=");
        let h = sign_with(
            FAKE_SIGN,
            "GET",
            "/api/v1/ebox/robots/robot",
            "",
            b"",
            "1700000000",
            "EXAMPLE1",
        );
        assert_eq!(h[0].1, "orxU8pFaQmG+P2MKlgnPMk8HZH2oMiZ3JM+BOyr/uSg=");
    }

    #[test]
    fn decrypts_python_ciphertext_and_roundtrips() {
        let c = Cloud::new(
            "example.invalid",
            Keys {
                payload_key: FAKE_PAYLOAD.into(),
                sign_key: FAKE_SIGN.into(),
            },
        )
        .unwrap();
        let v = c
            .decrypt("zq+6U6KDovGK8AeguPwVCcFnJmZq5h/yjUfT6LIb+J+6K0EAJ3QjNqlQcv+d1JXlmnO+cKnl6Q==")
            .unwrap();
        assert_eq!(v, json!({"code": 200, "msg": "ok"}));
        let ct = c.encrypt(br#"{"a":1}"#).unwrap();
        assert_eq!(c.decrypt(&ct).unwrap(), json!({"a": 1}));
    }
}
