//! Minimal SOCKS5 CONNECT server used by local forwarding rules.
//!
//! Only no-auth CONNECT is accepted. BIND/UDP and SOCKS4 are deliberately
//! rejected; the listener is meant to be private to the local machine by
//! default.

use std::io;

use tokio::io::{AsyncRead, AsyncReadExt, AsyncWrite, AsyncWriteExt};

use crate::CoreError;

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Socks5Target {
    pub host: String,
    pub port: u16,
}

/// Performs the SOCKS5 greeting and CONNECT request. Writes a failure reply for
/// malformed/unsupported requests, but never writes success: the caller must
/// open its tunnel first.
pub async fn read_request<S>(stream: &mut S) -> Result<Socks5Target, CoreError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let mut greeting = [0u8; 2];
    stream.read_exact(&mut greeting).await?;
    if greeting[0] != 0x05 {
        return Err(protocol_error("SOCKS5 客户端版本无效"));
    }
    let method_count = usize::from(greeting[1]);
    if method_count == 0 {
        return Err(protocol_error("SOCKS5 客户端没有提供认证方式"));
    }
    let mut methods = vec![0u8; method_count];
    stream.read_exact(&mut methods).await?;
    if !methods.contains(&0x00) {
        stream.write_all(&[0x05, 0xff]).await?;
        return Err(protocol_error("SOCKS5 客户端不支持无认证方式"));
    }
    stream.write_all(&[0x05, 0x00]).await?;

    let mut head = [0u8; 4];
    stream.read_exact(&mut head).await?;
    if head[0] != 0x05 {
        return Err(protocol_error("SOCKS5 请求版本无效"));
    }
    if head[1] != 0x01 {
        write_reply(stream, 0x07).await?;
        return Err(protocol_error("只支持 SOCKS5 CONNECT"));
    }
    if head[2] != 0x00 {
        write_reply(stream, 0x01).await?;
        return Err(protocol_error("SOCKS5 保留字段无效"));
    }

    let host = match head[3] {
        0x01 => {
            let mut address = [0u8; 4];
            stream.read_exact(&mut address).await?;
            std::net::Ipv4Addr::from(address).to_string()
        }
        0x04 => {
            let mut address = [0u8; 16];
            stream.read_exact(&mut address).await?;
            std::net::Ipv6Addr::from(address).to_string()
        }
        0x03 => {
            let mut length = [0u8; 1];
            stream.read_exact(&mut length).await?;
            let mut name = vec![0u8; usize::from(length[0])];
            stream.read_exact(&mut name).await?;
            String::from_utf8(name).map_err(|_| protocol_error("SOCKS5 目标主机名不是 UTF-8"))?
        }
        _ => {
            write_reply(stream, 0x08).await?;
            return Err(protocol_error("SOCKS5 地址类型不受支持"));
        }
    };
    if host.is_empty() {
        write_reply(stream, 0x01).await?;
        return Err(protocol_error("SOCKS5 目标主机为空"));
    }

    let mut port = [0u8; 2];
    stream.read_exact(&mut port).await?;
    let port = u16::from_be_bytes(port);
    if port == 0 {
        write_reply(stream, 0x01).await?;
        return Err(protocol_error("SOCKS5 目标端口无效"));
    }

    Ok(Socks5Target { host, port })
}

/// Convenience helper for tests and non-managed callers that can dial before
/// replying; the forwarding manager uses [`read_request`] + [`write_success`].
pub async fn accept_request<S>(stream: &mut S) -> Result<Socks5Target, CoreError>
where
    S: AsyncRead + AsyncWrite + Unpin,
{
    let target = read_request(stream).await?;
    write_success(stream).await?;
    Ok(target)
}

/// Writes a success reply after the tunnel is ready.
pub async fn write_success<S>(stream: &mut S) -> io::Result<()>
where
    S: AsyncWrite + Unpin,
{
    write_reply(stream, 0x00).await
}

/// Writes a failure reply (SOCKS5 REP code).
pub async fn write_failure<S>(stream: &mut S, reply: u8) -> io::Result<()>
where
    S: AsyncWrite + Unpin,
{
    write_reply(stream, reply).await
}

async fn write_reply<S>(stream: &mut S, reply: u8) -> io::Result<()>
where
    S: AsyncWrite + Unpin,
{
    stream
        .write_all(&[0x05, reply, 0x00, 0x01, 0, 0, 0, 0, 0, 0])
        .await?;
    stream.flush().await
}

fn protocol_error(message: &str) -> CoreError {
    CoreError::Io(io::Error::new(io::ErrorKind::InvalidData, message))
}

#[cfg(test)]
mod tests {
    use super::{accept_request, Socks5Target};
    use tokio::io::{AsyncReadExt, AsyncWriteExt};

    #[tokio::test]
    async fn accepts_domain_connect_and_writes_success() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(&[5, 1, 0]).await.unwrap();
        client.write_all(&[5, 1, 0, 3, 11]).await.unwrap();
        client.write_all(b"db.internal").await.unwrap();
        client.write_all(&3306u16.to_be_bytes()).await.unwrap();
        let task = tokio::spawn(async move { accept_request(&mut server).await });

        let mut method = [0u8; 2];
        client.read_exact(&mut method).await.unwrap();
        assert_eq!(method, [5, 0]);
        let mut reply = [0u8; 10];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(&reply[..4], &[5, 0, 0, 1]);
        assert_eq!(
            task.await.unwrap().unwrap(),
            Socks5Target {
                host: "db.internal".into(),
                port: 3306
            }
        );
    }

    #[tokio::test]
    async fn rejects_clients_without_no_auth() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(&[5, 1, 2]).await.unwrap();
        let task = tokio::spawn(async move { accept_request(&mut server).await });
        let mut method = [0u8; 2];
        client.read_exact(&mut method).await.unwrap();
        assert_eq!(method, [5, 0xff]);
        assert!(task.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn rejects_non_connect_with_reply_7() {
        let (mut client, mut server) = tokio::io::duplex(1024);
        client.write_all(&[5, 1, 0]).await.unwrap();
        let task = tokio::spawn(async move { accept_request(&mut server).await });
        let mut method = [0u8; 2];
        client.read_exact(&mut method).await.unwrap();
        client
            .write_all(&[5, 2, 0, 1, 0, 0, 0, 0, 0, 0])
            .await
            .unwrap();
        let mut reply = [0u8; 10];
        client.read_exact(&mut reply).await.unwrap();
        assert_eq!(reply[1], 7);
        assert!(task.await.unwrap().is_err());
    }

    #[tokio::test]
    async fn accepts_ipv4_and_ipv6_targets() {
        for (atyp, address, expected) in [
            (0x01, vec![127, 0, 0, 1], "127.0.0.1"),
            (0x04, std::net::Ipv6Addr::LOCALHOST.octets().to_vec(), "::1"),
        ] {
            let (mut client, mut server) = tokio::io::duplex(1024);
            client.write_all(&[5, 1, 0]).await.unwrap();
            let mut request = vec![5, 1, 0, atyp];
            request.extend_from_slice(&address);
            request.extend_from_slice(&22u16.to_be_bytes());
            client.write_all(&request).await.unwrap();
            let task = tokio::spawn(async move { accept_request(&mut server).await });
            let mut method = [0u8; 2];
            client.read_exact(&mut method).await.unwrap();
            let mut reply = [0u8; 10];
            client.read_exact(&mut reply).await.unwrap();
            assert_eq!(reply[1], 0);
            assert_eq!(task.await.unwrap().unwrap().host, expected);
        }
    }
}
