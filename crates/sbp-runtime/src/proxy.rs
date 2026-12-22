use crate::traffic::{Journal, Registry, Trace};
use base64::{Engine as _, engine::general_purpose::STANDARD};
use std::{
    io,
    sync::{
        Arc,
        atomic::{AtomicU64, Ordering},
    },
    time::Duration,
};
use tokio::{
    io::{AsyncReadExt, AsyncWriteExt},
    net::{TcpListener, TcpStream, UdpSocket},
    sync::{Semaphore, watch},
};

#[derive(Clone)]
pub struct Credentials {
    pub username: String,
    pub password: String,
}

#[derive(Clone)]
pub struct Endpoint {
    pub port: u16,
    pub username: String,
    pub password: String,
}

#[derive(Clone)]
pub(super) struct Backend {
    pub endpoint: Endpoint,
    // The health check goes straight to the selected transport, before routing.
    pub probe: Option<(String, Endpoint)>,
    pub registry: Option<Registry>,
}

#[derive(Default)]
pub struct Counters {
    pub sent: AtomicU64,
    pub received: AtomicU64,
}

pub async fn serve(
    listener: TcpListener,
    endpoint: watch::Receiver<Option<Backend>>,
    counters: Arc<Counters>,
    credentials: Option<Credentials>,
    from_tun: bool,
    traffic: Option<Journal>,
) {
    let limit = Arc::new(Semaphore::new(256));
    loop {
        let Ok((stream, _)) = listener.accept().await else {
            break;
        };
        // The TUN packet reader can synchronously open a SOCKS association
        // for its first DNS packet. Waiting for the engine on this socket
        // deadlocks startup: the engine needs this same reader to connect.
        // Reject early, never forward through an unverified endpoint.
        if from_tun && endpoint.borrow().is_none() {
            continue;
        }
        let Ok(permit) = limit.clone().try_acquire_owned() else {
            crate::diagnostics::Details::default().warn("proxy_busy");
            Trace::new(traffic.clone()).fail("Достигнут лимит соединений прокси");
            drop(stream);
            continue;
        };
        let mut endpoint = endpoint.clone();
        let counters = counters.clone();
        let credentials = credentials.clone();
        let trace = Trace::new(traffic.clone());
        tokio::spawn(async move {
            let _permit = permit;
            // Recheck at task start in case of a simultaneous reconnect.
            let target = if from_tun {
                endpoint.borrow_and_update().clone()
            } else {
                match tokio::time::timeout(
                    Duration::from_secs(20),
                    endpoint.wait_for(Option::is_some),
                )
                .await
                {
                    Ok(Ok(value)) => value.clone(),
                    _ => {
                        trace.fail("Прокси не дождался готовности движка");
                        return;
                    }
                }
            };
            if let Some(target) = target {
                tokio::select! {
                    result = handle(stream, target, counters, credentials, &trace) => trace.finish(result).await,
                    _ = endpoint.changed() => trace.interrupted(),
                }
            }
        });
    }
}

async fn handle(
    mut client: TcpStream,
    endpoint: Backend,
    counters: Arc<Counters>,
    credentials: Option<Credentials>,
    trace: &Trace,
) -> io::Result<()> {
    let connection = tokio::time::timeout(
        Duration::from_secs(20),
        handshake(&mut client, &endpoint, credentials.as_ref(), trace),
    )
    .await
    .inspect_err(|_| {
        crate::diagnostics::Details::default().warn("proxy_handshake_timeout");
    })??;
    let relay = async move {
        let mut upstream = match connection {
            Upstream::Tcp(stream) => stream,
            Upstream::Udp {
                control,
                relay,
                socket,
                client_port,
            } => {
                return udp_relay(client, control, socket, relay, client_port, counters, trace)
                    .await;
            }
        };
        let (mut cr, mut cw) = client.split();
        let (mut ur, mut uw) = upstream.split();
        let send = counted_copy(&mut cr, &mut uw, &counters.sent, trace, false);
        let receive = counted_copy(&mut ur, &mut cw, &counters.received, trace, true);
        tokio::try_join!(send, receive).map(|_| ())
    };
    tokio::pin!(relay);
    tokio::select! {
        result = &mut relay => result,
        _ = tokio::time::sleep(Duration::from_secs(2)) => {
            trace.report();
            relay.await
        }
    }
}

async fn counted_copy<R: tokio::io::AsyncRead + Unpin, W: tokio::io::AsyncWrite + Unpin>(
    read: &mut R,
    write: &mut W,
    counter: &AtomicU64,
    trace: &Trace,
    mut first_reply: bool,
) -> io::Result<()> {
    let download = first_reply;
    let mut buffer = [0u8; 16384];
    loop {
        let len = read.read(&mut buffer).await.inspect_err(|_| {
            trace.fail(if download {
                "Обрыв при чтении от движка"
            } else {
                "Приложение прервало передачу"
            });
        })?;
        if len == 0 {
            return write.shutdown().await;
        }
        write.write_all(&buffer[..len]).await.inspect_err(|_| {
            trace.fail(if download {
                "Не удалось передать ответ приложению"
            } else {
                "Не удалось передать данные движку"
            });
        })?;
        if first_reply {
            trace.answered();
            first_reply = false;
        }
        counter.fetch_add(len as u64, Ordering::Relaxed);
    }
}

enum Upstream {
    Tcp(TcpStream),
    Udp {
        control: TcpStream,
        relay: std::net::SocketAddr,
        socket: UdpSocket,
        client_port: u16,
    },
}

async fn handshake(
    client: &mut TcpStream,
    endpoint: &Backend,
    credentials: Option<&Credentials>,
    trace: &Trace,
) -> io::Result<Upstream> {
    let first = client.read_u8().await?;
    if first == 5 {
        trace.protocol("SOCKS5");
        let count = client.read_u8().await? as usize;
        let mut methods = vec![0; count];
        client.read_exact(&mut methods).await?;
        let method = if credentials.is_some() { 2 } else { 0 };
        if !methods.contains(&method) {
            client.write_all(&[5, 255]).await?;
            return Err(invalid());
        }
        client.write_all(&[5, method]).await?;
        if let Some(credentials) = credentials {
            if client.read_u8().await? != 1 {
                return Err(invalid());
            }
            let length = client.read_u8().await? as usize;
            let mut username = vec![0; length];
            client.read_exact(&mut username).await?;
            let length = client.read_u8().await? as usize;
            let mut password = vec![0; length];
            client.read_exact(&mut password).await?;
            let accepted = username == credentials.username.as_bytes()
                && password == credentials.password.as_bytes();
            client.write_all(&[1, if accepted { 0 } else { 1 }]).await?;
            if !accepted {
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        let mut header = [0; 4];
        client.read_exact(&mut header).await?;
        if header[0] != 5 || header[2] != 0 || ![1, 3].contains(&header[1]) {
            client.write_all(&[5, 7, 0, 1, 0, 0, 0, 0, 0, 0]).await?;
            return Err(invalid());
        }
        let destination = read_address(client, header[3]).await?;
        if header[1] == 3 {
            trace.protocol("UDP");
            let (control, bound) =
                upstream_command(endpoint, &[1, 0, 0, 0, 0, 0, 0], 3, trace).await?;
            let relay = socket_address(&bound)?;
            if !relay.ip().is_loopback() && !relay.ip().is_unspecified() {
                return Err(invalid());
            }
            if relay.port() == 0 {
                return Err(invalid());
            }
            let relay = std::net::SocketAddr::from((std::net::Ipv4Addr::LOCALHOST, relay.port()));
            let socket = UdpSocket::bind((client.local_addr()?.ip(), 0)).await?;
            let bound = socket.local_addr()?;
            let mut reply = vec![5, 0, 0];
            reply.extend(domain_address(&bound.ip().to_string(), bound.port())?);
            client.write_all(&reply).await?;
            let n = destination.len();
            return Ok(Upstream::Udp {
                control,
                relay,
                socket,
                client_port: u16::from_be_bytes([destination[n - 2], destination[n - 1]]),
            });
        }
        let remote = upstream(endpoint, &destination, trace).await;
        client
            .write_all(&[
                5,
                if remote.is_ok() { 0 } else { 1 },
                0,
                1,
                0,
                0,
                0,
                0,
                0,
                0,
            ])
            .await?;
        remote.map(Upstream::Tcp)
    } else {
        trace.protocol("HTTP");
        let mut bytes = vec![first];
        while !bytes.ends_with(b"\r\n\r\n") {
            if bytes.len() >= 32768 {
                return Err(invalid());
            }
            bytes.push(client.read_u8().await?);
        }
        let text = std::str::from_utf8(&bytes).map_err(|_| invalid())?;
        if let Some(credentials) = credentials {
            let expected =
                STANDARD.encode(format!("{}:{}", credentials.username, credentials.password));
            let headers: Vec<_> = text
                .split("\r\n")
                .skip(1)
                .filter_map(|line| line.split_once(':'))
                .filter(|(name, _)| name.eq_ignore_ascii_case("Proxy-Authorization"))
                .collect();
            let accepted = headers.len() == 1
                && headers[0]
                    .1
                    .trim()
                    .split_once(' ')
                    .is_some_and(|(scheme, value)| {
                        scheme.eq_ignore_ascii_case("Basic") && value.trim() == expected
                    });
            if !accepted {
                client.write_all(b"HTTP/1.1 407 Proxy Authentication Required\r\nProxy-Authenticate: Basic realm=\"SBP App\"\r\nContent-Length: 0\r\nConnection: close\r\n\r\n").await?;
                return Err(io::ErrorKind::PermissionDenied.into());
            }
        }
        let mut lines = text.split("\r\n");
        let request: Vec<_> = lines
            .next()
            .ok_or_else(invalid)?
            .split_whitespace()
            .collect();
        if request.len() != 3 || !matches!(request[2], "HTTP/1.1" | "HTTP/1.0") {
            return Err(invalid());
        }
        let connect = request[0] == "CONNECT";
        if connect {
            trace.protocol("CONNECT");
        }
        let url = url::Url::parse(&if connect {
            format!("http://{}/", request[1])
        } else {
            request[1].into()
        })
        .map_err(|_| invalid())?;
        if url.scheme() != "http" || !url.username().is_empty() || url.password().is_some() {
            return Err(invalid());
        }
        let host = url.host_str().ok_or_else(invalid)?.trim_matches(['[', ']']);
        let port = url.port_or_known_default().ok_or_else(invalid)?;
        let destination = domain_address(host, port)?;
        let mut remote = match upstream(endpoint, &destination, trace).await {
            Ok(v) => v,
            Err(e) => {
                client
                    .write_all(b"HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n")
                    .await?;
                return Err(e);
            }
        };
        if connect {
            client
                .write_all(b"HTTP/1.1 200 Connection Established\r\n\r\n")
                .await?;
        } else {
            let mut path = url.path().to_owned();
            if let Some(query) = url.query() {
                path.push('?');
                path.push_str(query);
            }
            let mut header = format!("{} {} {}\r\n", request[0], path, request[2]);
            for line in lines.filter(|l| !l.is_empty()) {
                let (name, _) = line.split_once(':').ok_or_else(invalid)?;
                if !["proxy-authorization", "proxy-connection", "connection"]
                    .contains(&name.to_ascii_lowercase().as_str())
                {
                    header.push_str(line);
                    header.push_str("\r\n");
                }
            }
            header.push_str("Connection: close\r\n\r\n");
            remote.write_all(header.as_bytes()).await?;
        }
        Ok(Upstream::Tcp(remote))
    }
}

fn invalid() -> io::Error {
    io::Error::new(io::ErrorKind::InvalidData, "invalid proxy request")
}

pub fn domain_address(host: &str, port: u16) -> io::Result<Vec<u8>> {
    let mut destination = match host.parse::<std::net::IpAddr>() {
        Ok(std::net::IpAddr::V4(ip)) => {
            let mut v = vec![1];
            v.extend(ip.octets());
            v
        }
        Ok(std::net::IpAddr::V6(ip)) => {
            let mut v = vec![4];
            v.extend(ip.octets());
            v
        }
        Err(_) => {
            if host.is_empty() || host.len() > 255 {
                return Err(invalid());
            }
            let mut v = vec![3, host.len() as u8];
            v.extend(host.as_bytes());
            v
        }
    };
    destination.extend(port.to_be_bytes());
    Ok(destination)
}

async fn read_address(stream: &mut TcpStream, kind: u8) -> io::Result<Vec<u8>> {
    let mut address = vec![kind];
    let len = match kind {
        1 => 4,
        4 => 16,
        3 => {
            let n = stream.read_u8().await?;
            if n == 0 {
                return Err(invalid());
            }
            address.push(n);
            n as usize
        }
        _ => return Err(invalid()),
    };
    let mut bytes = vec![0; len + 2];
    stream.read_exact(&mut bytes).await?;
    address.extend(bytes);
    Ok(address)
}

async fn upstream(endpoint: &Backend, destination: &[u8], trace: &Trace) -> io::Result<TcpStream> {
    trace.destination(destination);
    upstream_command(endpoint, destination, 1, trace)
        .await
        .map(|(stream, _)| stream)
}

async fn upstream_command(
    endpoint: &Backend,
    destination: &[u8],
    command: u8,
    trace: &Trace,
) -> io::Result<(TcpStream, Vec<u8>)> {
    let result = async {
        let mut remote = open_authenticated(&endpoint.endpoint).await?;
        if let Some(registry) = &endpoint.registry
            && let Ok(local) = remote.local_addr()
        {
            registry.register(local.port(), trace);
        }
        let mut request = vec![5, command, 0];
        request.extend(destination);
        remote.write_all(&request).await?;
        let mut header = [0; 4];
        remote.read_exact(&mut header).await?;
        if header[..3] != [5, 0, 0] {
            return Err(io::Error::new(
                io::ErrorKind::ConnectionRefused,
                "engine connection failed",
            ));
        }
        let address = read_address(&mut remote, header[3]).await?;
        Ok((remote, address))
    }
    .await;
    if result.is_err() {
        crate::diagnostics::Details::default().warn("proxy_upstream_failed");
    }
    result
}
pub(super) async fn open_listener_probe(endpoint: &Endpoint) -> io::Result<TcpStream> {
    // Windows can retry a refused loopback SYN long after the engine has
    // opened its listener. Only bound the dial, not SOCKS auth or user traffic.
    #[cfg(windows)]
    {
        let dial = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, endpoint.port));
        let socket = tokio::time::timeout(Duration::from_millis(100), dial).await??;
        authenticate(socket, endpoint).await
    }
    #[cfg(not(windows))]
    open_authenticated(endpoint).await
}

pub(super) async fn open_authenticated(endpoint: &Endpoint) -> io::Result<TcpStream> {
    let remote = TcpStream::connect((std::net::Ipv4Addr::LOCALHOST, endpoint.port)).await?;
    authenticate(remote, endpoint).await
}

async fn authenticate(mut remote: TcpStream, endpoint: &Endpoint) -> io::Result<TcpStream> {
    remote.write_all(&[5, 1, 2]).await?;
    let mut reply = [0; 2];
    remote.read_exact(&mut reply).await?;
    if reply != [5, 2] {
        return Err(invalid());
    }
    let mut auth = vec![1, endpoint.username.len() as u8];
    auth.extend(endpoint.username.as_bytes());
    auth.push(endpoint.password.len() as u8);
    auth.extend(endpoint.password.as_bytes());
    remote.write_all(&auth).await?;
    remote.read_exact(&mut reply).await?;
    if reply != [1, 0] {
        return Err(io::Error::new(
            io::ErrorKind::PermissionDenied,
            "engine authentication failed",
        ));
    }
    Ok(remote)
}

pub(super) fn socket_address(address: &[u8]) -> io::Result<std::net::SocketAddr> {
    let ip = match address.first() {
        Some(1) if address.len() == 7 => std::net::IpAddr::V4(std::net::Ipv4Addr::new(
            address[1], address[2], address[3], address[4],
        )),
        Some(4) if address.len() == 19 => std::net::IpAddr::V6(std::net::Ipv6Addr::from(
            <[u8; 16]>::try_from(&address[1..17]).map_err(|_| invalid())?,
        )),
        _ => return Err(invalid()),
    };
    let n = address.len();
    Ok(std::net::SocketAddr::new(
        ip,
        u16::from_be_bytes([address[n - 2], address[n - 1]]),
    ))
}

fn udp_payload(packet: &[u8]) -> Option<usize> {
    if packet.len() < 4 || packet[..3] != [0, 0, 0] {
        return None;
    }
    let offset = match packet[3] {
        1 => 10,
        4 => 22,
        3 if packet.len() >= 5 && packet[4] > 0 => 7 + packet[4] as usize,
        _ => return None,
    };
    (packet.len() >= offset).then_some(offset)
}

async fn udp_relay(
    mut client: TcpStream,
    mut control: TcpStream,
    socket: UdpSocket,
    relay: std::net::SocketAddr,
    client_port: u16,
    counters: Arc<Counters>,
    trace: &Trace,
) -> io::Result<()> {
    let remote = UdpSocket::bind("127.0.0.1:0").await?;
    remote.connect(relay).await?;
    let peer = client.peer_addr()?.ip();
    let mut client_address = None;
    let mut first_reply = true;
    let mut incoming = vec![0; 65536];
    let mut outgoing = vec![0; 65536];
    let mut control_byte = [0];
    let mut client_byte = [0];
    loop {
        tokio::select! {
            received = socket.recv_from(&mut outgoing) => {
                let (length, source) = received?;
                if source.ip() != peer || (client_port != 0 && source.port() != client_port) || client_address.is_some_and(|old| old != source) { continue; }
                let Some(offset) = udp_payload(&outgoing[..length]) else { continue };
                // UDP ASSOCIATE names the client's socket, not the destination.
                // The router chooses one outbound using the first datagram.
                if client_address.is_none() {
                    trace.destination(&outgoing[3..offset]);
                }
                client_address = Some(source);
                remote.send(&outgoing[..length]).await?;
                counters.sent.fetch_add((length - offset) as u64, Ordering::Relaxed);
            },
            received = remote.recv(&mut incoming) => {
                let length = received?;
                if let (Some(address), Some(offset)) = (client_address, udp_payload(&incoming[..length])) {
                    socket.send_to(&incoming[..length], address).await?;
                    if first_reply {
                        trace.answered();
                        first_reply = false;
                    }
                    counters.received.fetch_add((length - offset) as u64, Ordering::Relaxed);
                }
            },
            result = control.read(&mut control_byte) => return result.map(|_| ()),
            result = client.read(&mut client_byte) => return result.map(|_| ()),
            _ = tokio::time::sleep(Duration::from_secs(120)) => return Ok(()),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn tun_dns_cannot_hold_the_packet_reader_during_startup_or_switch() {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let (tx, rx) = watch::channel(None);
        let server = tokio::spawn(serve(listener, rx, Default::default(), None, true, None));
        let probe = || async {
            let mut stream = TcpStream::connect(addr).await.unwrap();
            let _ = stream.write_all(&[5, 1, 0]).await;
            tokio::time::timeout(Duration::from_secs(1), async {
                let mut buf = [0; 2];
                stream.read_exact(&mut buf).await.map(|_| buf)
            })
            .await
            .expect("TUN DNS blocked on the unready endpoint")
        };
        assert!(probe().await.is_err());
        tx.send_replace(Some(Backend {
            registry: None,
            probe: None,
            endpoint: Endpoint {
                port: 1,
                username: String::new(),
                password: String::new(),
            },
        }));
        assert_eq!(probe().await.unwrap(), [5, 0]);
        tx.send_replace(None);
        assert!(probe().await.is_err());
        server.abort();
    }
}
