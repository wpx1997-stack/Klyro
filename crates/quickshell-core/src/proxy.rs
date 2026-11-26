//! Proxy handshakes used before an SSH connection.
//!
//! The proxy is a plain TCP hop in front of the SSH server. HTTP uses CONNECT
//! with optional Basic authentication; SOCKS5 uses no-auth or RFC 1929
//! username/password. Secrets are only kept in [`ProxyConfig`] and are never
//! included in errors.

use std::pin::Pin;
use std::task::{Context, Poll};

use base64::Engine;
use secrecy::ExposeSecret;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt, ReadBuf};

use crate::config::{ProxyConfig, ProxyKind};
use crate::CoreError;

const MAX_HTTP_HEADER: usize = 16 * 1024;

/// A stream that first serves bytes read past a proxy handshake, then delegates
/// to the underlying connection. HTTP CONNECT can deliver the SSH banner in
/// the same packet as the response headers.
pub(crate) struct ProxyStream<S> {
    inner: S,
    prefix: Vec<u8>,
    prefix_pos: usize,
}

impl<S> std::fmt::Debug for ProxyStream<S> {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("ProxyStream")
            .field("prefix_bytes", &self.prefix.len())
            .finish_non_exhaustive()
    }
}

pub(crate) fn raw_stream<S>(stream: S) -> ProxyStream<S> {
    ProxyStream::raw(stream)
}

impl<S> ProxyStream<S> {
    fn raw(inner: S) -> Self {
        ProxyStream {
            inner,
            prefix: Vec::new(),
            prefix_pos: 0,
        }
    }

    fn with_prefix(inner: S, prefix: Vec<u8>) -> Self {
        ProxyStream {
            inner,
            prefix,
            prefix_pos: 0,
        }
    }
}

impl<S: AsyncRead + Unpin> AsyncRead for ProxyStream<S> {
    fn poll_read(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &mut ReadBuf<'_>,
    ) -> Poll<std::io::Result<()>> {
        if self.prefix_pos < self.prefix.len() {
            let remaining = &self.prefix[self.prefix_pos..];
            let take = remaining.len().min(buf.remaining());
            if take == 0 {
                return Poll::Ready(Ok(()));
            }
            let now = &remaining[..take];
            buf.put_slice(now);
            self.prefix_pos += take;
            return Poll::Ready(Ok(()));
        }
        Pin::new(&mut self.inner).poll_read(cx, buf)
    }
}

impl<S: AsyncWrite + Unpin> AsyncWrite for ProxyStream<S> {
    fn poll_write(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
        buf: &[u8],
    ) -> Poll<std::io::Result<usize>> {
        Pin::new(&mut self.inner).poll_write(cx, buf)
    }

    fn poll_flush(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_flush(cx)
    }

    fn poll_shutdown(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<std::io::Result<()>> {
        Pin::new(&mut self.inner).poll_shutdown(cx)
    }
}

/// Negotiates `proxy` for a connection to `target_host:target_port`.
pub(crate) async fn negotiate_stream<S>(
    stream: S,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream<S>, CoreError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    match proxy.kind {
        ProxyKind::Http => http_connect(stream, proxy, target_host, target_port).await,
        ProxyKind::Socks5 => socks5_connect(stream, proxy, target_host, target_port).await,
    }
}

async fn http_connect<S>(
    mut stream: S,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream<S>, CoreError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let authority = authority(target_host, target_port);
    let mut request = format!(
        "CONNECT {authority} HTTP/1.1\r\nHost: {authority}\r\nProxy-Connection: keep-alive\r\n"
    );
    if let Some(username) = &proxy.username {
        let password = proxy
            .password
            .as_ref()
            .map(|secret| secret.expose_secret())
            .unwrap_or("");
        let credentials = format!("{username}:{password}");
        let encoded = base64::engine::general_purpose::STANDARD.encode(credentials);
        request.push_str(&format!("Proxy-Authorization: Basic {encoded}\r\n"));
    }
    request.push_str("\r\n");
    stream
        .write_all(request.as_bytes())
        .await
        .map_err(proxy_io)?;
    stream.flush().await.map_err(proxy_io)?;

    let mut response = Vec::new();
    let header_end = loop {
        if let Some(position) = find_header_end(&response) {
            break position;
        }
        if response.len() >= MAX_HTTP_HEADER {
            return Err(CoreError::Proxy("HTTP 代理响应头过长".into()));
        }
        let mut chunk = [0u8; 1024];
        let read = stream.read(&mut chunk).await.map_err(proxy_io)?;
        if read == 0 {
            return Err(CoreError::Proxy("HTTP 代理在响应前关闭了连接".into()));
        }
        response.extend_from_slice(&chunk[..read]);
    };

    let header = String::from_utf8_lossy(&response[..header_end]);
    let status = header
        .lines()
        .next()
        .and_then(|line| line.split_whitespace().nth(1))
        .and_then(|value| value.parse::<u16>().ok())
        .ok_or_else(|| CoreError::Proxy("HTTP 代理返回了无效的状态行".into()))?;
    if status != 200 {
        return Err(CoreError::Proxy(format!(
            "HTTP 代理拒绝了 CONNECT（状态码 {status}）"
        )));
    }

    let prefix = response[header_end..].to_vec();
    Ok(ProxyStream::with_prefix(stream, prefix))
}

async fn socks5_connect<S>(
    mut stream: S,
    proxy: &ProxyConfig,
    target_host: &str,
    target_port: u16,
) -> Result<ProxyStream<S>, CoreError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut methods = vec![0x00u8];
    if proxy.username.is_some() {
        methods.push(0x02);
    }
    let mut greeting = vec![0x05, methods.len() as u8];
    greeting.extend_from_slice(&methods);
    stream.write_all(&greeting).await.map_err(proxy_io)?;
    stream.flush().await.map_err(proxy_io)?;

    let mut selection = [0u8; 2];
    stream.read_exact(&mut selection).await.map_err(proxy_io)?;
    if selection[0] != 0x05 {
        return Err(CoreError::Proxy("SOCKS5 代理返回了错误的版本".into()));
    }
    match selection[1] {
        0x00 => {}
        0x02 => {
            let username = proxy
                .username
                .as_deref()
                .ok_or_else(|| CoreError::Proxy("SOCKS5 代理要求用户名密码".into()))?;
            let password = proxy
                .password
                .as_ref()
                .map(|secret| secret.expose_secret())
                .unwrap_or("");
            if username.len() > 255 || password.len() > 255 {
                return Err(CoreError::Proxy("SOCKS5 用户名或密码过长".into()));
            }
            let mut auth = vec![0x01, username.len() as u8];
            auth.extend_from_slice(username.as_bytes());
            auth.push(password.len() as u8);
            auth.extend_from_slice(password.as_bytes());
            stream.write_all(&auth).await.map_err(proxy_io)?;
            stream.flush().await.map_err(proxy_io)?;

            let mut reply = [0u8; 2];
            stream.read_exact(&mut reply).await.map_err(proxy_io)?;
            if reply != [0x01, 0x00] {
                return Err(CoreError::Proxy("SOCKS5 代理拒绝了用户名或密码".into()));
            }
        }
        0xff => {
            return Err(CoreError::Proxy("SOCKS5 代理不接受可用的认证方式".into()));
        }
        method => {
            return Err(CoreError::Proxy(format!(
                "SOCKS5 代理选择了不支持的认证方式 {method}"
            )));
        }
    }

    let address = encode_address(target_host)?;
    let mut request = vec![0x05, 0x01, 0x00];
    request.extend_from_slice(&address);
    request.extend_from_slice(&target_port.to_be_bytes());
    stream.write_all(&request).await.map_err(proxy_io)?;
    stream.flush().await.map_err(proxy_io)?;

    let mut head = [0u8; 4];
    stream.read_exact(&mut head).await.map_err(proxy_io)?;
    if head[0] != 0x05 {
        return Err(CoreError::Proxy("SOCKS5 代理返回了错误的版本".into()));
    }
    if head[1] != 0x00 {
        return Err(CoreError::Proxy(socks5_reply_error(head[1])));
    }
    let address_len = match head[3] {
        0x01 => 4,
        0x04 => 16,
        0x03 => {
            let mut length = [0u8; 1];
            stream.read_exact(&mut length).await.map_err(proxy_io)?;
            usize::from(length[0])
        }
        other => {
            return Err(CoreError::Proxy(format!(
                "SOCKS5 代理返回了不支持的地址类型 {other}"
            )));
        }
    };
    let mut discard = vec![0u8; address_len + 2];
    stream.read_exact(&mut discard).await.map_err(proxy_io)?;

    Ok(ProxyStream::raw(stream))
}

fn authority(host: &str, port: u16) -> String {
    let host = host.trim();
    if host.contains(':') && !(host.starts_with('[') && host.ends_with(']')) {
        format!("[{host}]:{port}")
    } else {
        format!("{host}:{port}")
    }
}

fn find_header_end(bytes: &[u8]) -> Option<usize> {
    bytes
        .windows(4)
        .position(|window| window == b"\r\n\r\n")
        .map(|position| position + 4)
}

fn encode_address(host: &str) -> Result<Vec<u8>, CoreError> {
    let host = host.trim().trim_start_matches('[').trim_end_matches(']');
    if let Ok(address) = host.parse::<std::net::Ipv4Addr>() {
        let mut out = vec![0x01];
        out.extend_from_slice(&address.octets());
        return Ok(out);
    }
    if let Ok(address) = host.parse::<std::net::Ipv6Addr>() {
        let mut out = vec![0x04];
        out.extend_from_slice(&address.octets());
        return Ok(out);
    }
    let bytes = host.as_bytes();
    if bytes.is_empty() || bytes.len() > 255 {
        return Err(CoreError::Proxy("SOCKS5 目标主机名长度无效".into()));
    }
    let mut out = vec![0x03, bytes.len() as u8];
    out.extend_from_slice(bytes);
    Ok(out)
}

fn socks5_reply_error(reply: u8) -> String {
    let reason = match reply {
        0x01 => "一般故障",
        0x02 => "连接不被允许",
        0x03 => "网络不可达",
        0x04 => "主机不可达",
        0x05 => "连接被拒绝",
        0x06 => "TTL 过期",
        0x07 => "不支持的命令",
        0x08 => "不支持的地址类型",
        _ => "未知错误",
    };
    format!("SOCKS5 代理连接失败：{reason}")
}

fn proxy_io(error: std::io::Error) -> CoreError {
    CoreError::Proxy(error.to_string())
}

#[cfg(test)]
mod tests {
    use super::{negotiate_stream, ProxyConfig, ProxyKind};
    use secrecy::SecretString;
    use tokio::io::{AsyncReadExt, AsyncWriteExt, DuplexStream};

    fn http_proxy(auth: bool) -> ProxyConfig {
        ProxyConfig {
            kind: ProxyKind::Http,
            host: "proxy.local".into(),
            port: 3128,
            username: auth.then(|| "user".into()),
            password: auth.then(|| SecretString::from("pass".to_owned())),
        }
    }

    fn socks_proxy(auth: bool) -> ProxyConfig {
        ProxyConfig {
            kind: ProxyKind::Socks5,
            host: "proxy.local".into(),
            port: 1080,
            username: auth.then(|| "user".into()),
            password: auth.then(|| SecretString::from("pass".to_owned())),
        }
    }

    async fn read_header(stream: &mut DuplexStream) -> String {
        let mut request = Vec::new();
        let mut byte = [0u8; 1];
        while !request.ends_with(b"\r\n\r\n") {
            stream.read_exact(&mut byte).await.unwrap();
            request.push(byte[0]);
        }
        String::from_utf8(request).unwrap()
    }

    #[tokio::test]
    async fn http_connect_sends_basic_auth_and_preserves_trailing_bytes() {
        let (client, mut server) = tokio::io::duplex(64 * 1024);
        let task = tokio::spawn(async move {
            let text = read_header(&mut server).await;
            assert!(text.starts_with("CONNECT target.example:22 HTTP/1.1\r\n"));
            assert!(text.contains("Proxy-Authorization: Basic dXNlcjpwYXNz"));
            server
                .write_all(b"HTTP/1.1 200 Connection established\r\n\r\nSSH-2.0-test\r\n")
                .await
                .unwrap();
        });

        let mut stream = negotiate_stream(client, &http_proxy(true), "target.example", 22)
            .await
            .unwrap();
        let mut banner = Vec::new();
        stream.read_to_end(&mut banner).await.unwrap();
        assert_eq!(banner, b"SSH-2.0-test\r\n");
        task.await.unwrap();
    }

    #[tokio::test]
    async fn http_non_200_is_a_proxy_error() {
        let (client, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let _ = read_header(&mut server).await;
            server
                .write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\n\r\n")
                .await
                .unwrap();
        });

        let error = negotiate_stream(client, &http_proxy(false), "target.example", 22)
            .await
            .unwrap_err();
        assert!(matches!(error, crate::CoreError::Proxy(message) if message.contains("407")));
        task.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_without_auth_connects_to_domain_target() {
        let (client, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let mut greeting = [0u8; 3];
            server.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 1, 0]);
            server.write_all(&[5, 0]).await.unwrap();

            let mut request = [0u8; 4];
            server.read_exact(&mut request).await.unwrap();
            assert_eq!(&request[..4], &[5, 1, 0, 3]);
            let mut length = [0u8; 1];
            server.read_exact(&mut length).await.unwrap();
            let mut host = vec![0u8; usize::from(length[0])];
            server.read_exact(&mut host).await.unwrap();
            assert_eq!(host, b"target.example");
            let mut port = [0u8; 2];
            server.read_exact(&mut port).await.unwrap();
            assert_eq!(u16::from_be_bytes(port), 22);
            server
                .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
        });

        let _stream = negotiate_stream(client, &socks_proxy(false), "target.example", 22)
            .await
            .unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_uses_username_password_when_selected() {
        let (client, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let mut greeting = [0u8; 4];
            server.read_exact(&mut greeting).await.unwrap();
            assert_eq!(greeting, [5, 2, 0, 2]);
            server.write_all(&[5, 2]).await.unwrap();

            let mut auth_head = [0u8; 2];
            server.read_exact(&mut auth_head).await.unwrap();
            assert_eq!(auth_head, [1, 4]);
            let mut username = [0u8; 4];
            server.read_exact(&mut username).await.unwrap();
            assert_eq!(&username, b"user");
            let mut password_len = [0u8; 1];
            server.read_exact(&mut password_len).await.unwrap();
            assert_eq!(password_len[0], 4);
            let mut password = [0u8; 4];
            server.read_exact(&mut password).await.unwrap();
            assert_eq!(&password, b"pass");
            server.write_all(&[1, 0]).await.unwrap();

            let mut request = [0u8; 4];
            server.read_exact(&mut request).await.unwrap();
            let mut rest = vec![0u8; 4 + 2];
            server.read_exact(&mut rest).await.unwrap();
            server
                .write_all(&[5, 0, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
        });

        let _stream = negotiate_stream(client, &socks_proxy(true), "10.0.0.5", 22)
            .await
            .unwrap();
        task.await.unwrap();
    }

    #[tokio::test]
    async fn socks5_failure_reply_is_reported_without_secrets() {
        let (client, mut server) = tokio::io::duplex(4096);
        let task = tokio::spawn(async move {
            let mut greeting = [0u8; 4];
            server.read_exact(&mut greeting).await.unwrap();
            server.write_all(&[5, 2]).await.unwrap();
            let mut auth = [0u8; 10];
            server.read_exact(&mut auth).await.unwrap();
            server.write_all(&[1, 0]).await.unwrap();
            let mut request = [0u8; 10];
            server.read_exact(&mut request).await.unwrap();
            server
                .write_all(&[5, 5, 0, 1, 0, 0, 0, 0, 0, 0])
                .await
                .unwrap();
        });

        let error = negotiate_stream(client, &socks_proxy(true), "10.0.0.5", 22)
            .await
            .unwrap_err();
        let message = error.to_string();
        assert!(message.contains("连接被拒绝"), "{message}");
        assert!(!message.contains("pass"), "{message}");
        task.await.unwrap();
    }
}
