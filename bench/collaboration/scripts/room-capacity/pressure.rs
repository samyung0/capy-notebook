// Mixed room pressure, appended after measure.rs. Keep the same eight rooms
// busy at each step so increasing the count changes the idle population.
const PRESSURE_ACTIVE: usize = 8;
const PRESSURE_SIZE: usize = 4000;
const PRESSURE_EDITS: usize = 16;
const PRESSURE_BATCH: usize = 50;
const PRESSURE_ASSETS: [&str; 4] = ["a", "b", "c", "d"];

#[derive(serde::Serialize, serde::Deserialize)]
struct PressureRoom {
    user: String,
    material: String,
    name: String,
    board: bool,
}

fn pressure_text() -> String {
    "x".repeat(300)
}

fn pressure_roster() -> Vec<PressureRoom> {
    let path = std::env::var("CAPY_BENCH_ROSTER").unwrap();
    let rooms: Vec<PressureRoom> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    assert!(rooms.len() >= PRESSURE_ACTIVE);
    rooms
}

#[tokio::test]
async fn pressure_seed() {
    use futures::stream;
    let env = env().expect("integration environment");
    assert!(env.api.is_some());
    let path = std::env::var("CAPY_BENCH_ROSTER").unwrap();
    let n: usize = std::env::var("CAPY_BENCH_ROOMS").unwrap().parse().unwrap();
    assert!(n >= PRESSURE_ACTIVE && n.is_multiple_of(2));
    let server = start(&env).await;
    let blocks: Vec<_> = (0..PRESSURE_SIZE)
        .map(|i| {
            serde_json::json!({
                "type":"p", "id":format!("p{i}"), "children":[{"text":pressure_text()}]
            })
        })
        .collect();
    let rooms = stream::iter(0..n)
        .map(|i| {
            let (env, port, blocks) = (&env, server.port, &blocks);
            async move {
                let board = i % 2 == 0;
                let (user, material, name) = if board {
                    let (user, mid, room, assets) = canvas_with_assets(env, &PRESSURE_ASSETS).await;
                    let mut c = Client::at_board(port, &room, &user).await;
                    assert_eq!(c.acked_count().await, 1);
                    let fill = ink_update(&mut c, 0, PRESSURE_SIZE);
                    c.stored(&fill, "strokes").await;
                    let images = c.edited(|doc| {
                        for (j, asset) in assets.iter().enumerate() {
                            draw_block(
                                doc,
                                &format!("img{j}"),
                                "affine:image",
                                &[("prop:sourceId", asset)],
                            );
                        }
                    });
                    c.stored(&images, "images").await;
                    (user, mid, room)
                } else {
                    let (user, mid) =
                        note_with(env, serde_json::Value::Array(blocks.clone())).await;
                    let name = format!("material:{mid}:schema:1");
                    let mut c = synced(port, &name, &user, &pressure_text()).await;
                    assert_eq!(c.acked_count().await, 1);
                    c.type_text(".").await;
                    assert_eq!(c.acked_count().await, 1);
                    persisted(&mut c, "seed").await;
                    (user, mid, name)
                };
                if i % 32 == 0 {
                    println!("seeded_index={i}");
                }
                PressureRoom {
                    user,
                    material,
                    name,
                    board,
                }
            }
        })
        .buffered(4)
        .collect::<Vec<_>>()
        .await;
    unloaded(server.port).await;
    let db = db(&env).await;
    for room in &rooms {
        room.check_storage(&db).await;
    }
    std::fs::write(path, serde_json::to_vec(&rooms).unwrap()).unwrap();
}

impl PressureRoom {
    async fn check_storage(&self, db: &tokio_postgres::Client) {
        let assets: Vec<_> = PRESSURE_ASSETS
            .iter()
            .map(|name| format!("{name}_{}", self.material))
            .collect();
        let expected = images_of(&assets.iter().map(String::as_str).collect::<Vec<_>>());
        for _ in 0..100 {
            let row = db
                .query_one(
                    "SELECT d.log_rows, d.stored_version = d.projected_version,
                        d.base_projection->0->'images', m.content->'value'->0->'images'
                 FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id
                 WHERE m.id=$1",
                    &[&self.material],
                )
                .await
                .unwrap();
            if row.get::<_, i32>(0) == 0 && (!self.board || row.get::<_, bool>(1)) {
                if self.board {
                    for col in [2, 3] {
                        assert_eq!(
                            row.get::<_, serde_json::Value>(col),
                            expected,
                            "{}",
                            self.material
                        );
                    }
                }
                return;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!(
            "fold or board projection still pending for {}",
            self.material
        );
    }

    fn complete(&self, client: &Client, waves: usize) -> bool {
        if self.board {
            return ink_count(&client.doc)
                == PRESSURE_SIZE + 2 * waves * (PRESSURE_BATCH + PRESSURE_EDITS - 1);
        }
        let text = client.block_text();
        text.starts_with(&format!("{}.", pressure_text()))
            && text.len() == pressure_text().len() + 1 + 2 * waves * PRESSURE_EDITS
            && ['a', 'b']
                .into_iter()
                .all(|ch| text.matches(ch).count() == waves * PRESSURE_EDITS)
    }

    async fn open(&self, host: &str, port: u16, waves: usize) -> Option<Client> {
        self.open_matching(host, port, |c| self.complete(c, waves))
            .await
    }

    async fn open_matching(
        &self,
        host: &str,
        port: u16,
        check: impl Fn(&Client) -> bool,
    ) -> Option<Client> {
        let mut client = Client::open_at(host, port).await;
        client
            .join(
                &self.name,
                &token_for(&self.name, &self.user, "write", 1800),
            )
            .await;
        if !tokio::time::timeout(Duration::from_secs(10), pressure_admitted(&mut client))
            .await
            .expect("join timeout")
            .expect("socket closed during ramp")
        {
            return None;
        }
        let sv = client.doc.transact().state_vector().encode_v1();
        client.send(5, &sync(0, &sv)).await;
        assert!(client.settle(check).await, "sync {}", self.name);
        assert_eq!(client.acked_count().await, 1);
        Some(client)
    }
}

// The normal client reopens a socket closed at its ten-second no-room
// deadline, including while waiting after a memory refusal.
async fn pressure_frame(client: &mut Client) -> Option<Vec<u8>> {
    loop {
        match client
            .ws
            .next()
            .await
            .expect("socket ended")
            .expect("frame")
        {
            Ws::Ping(_) | Ws::Pong(_) => continue,
            Ws::Binary(bytes) => return Some(bytes.to_vec()),
            Ws::Close(Some(close))
                if u16::from(close.code) == 1008 && close.reason == "no room joined" =>
            {
                return None;
            }
            other => panic!("unexpected join response {other:?}"),
        }
    }
}

async fn pressure_admitted(client: &mut Client) -> Option<bool> {
    let bytes = pressure_frame(client).await?;
    if let Some(joined) = client.took(&bytes, 1).await {
        assert_eq!(joined[0], 1);
    } else {
        let reason = client.until(2).await.expect("join refusal");
        assert_eq!(text_payload(&reason), "collaboration-busy");
        return Some(false);
    }
    Some(true)
}

#[tokio::test]
async fn pressure_check() {
    pressure_reopen(true).await;
}

// A stop during background unload can leave durable rows to replay. Keep
// the normal check strict and exercise that shutdown case separately.
#[tokio::test]
async fn pressure_replay() {
    pressure_reopen(false).await;
}

async fn pressure_reopen(drained: bool) {
    use yrs::Map as _;
    let waves = std::env::var("CAPY_BENCH_WAVES").unwrap().parse().unwrap();
    let env = env().expect("integration environment");
    let db = db(&env).await;
    let roster = pressure_roster();
    let edited = &roster[..PRESSURE_ACTIVE];
    if drained {
        for room in edited {
            room.check_storage(&db).await;
        }
    }
    let server = start(&env).await;
    for room in edited {
        let c = room.open("127.0.0.1", server.port, waves).await.unwrap();
        if room.board {
            for (j, asset) in PRESSURE_ASSETS.iter().enumerate() {
                let image = map_at(&c.doc, &["blocks", &format!("img{j}")]).unwrap();
                let txn = c.doc.transact();
                assert_eq!(
                    image.get(&txn, "prop:sourceId").unwrap().to_string(&txn),
                    format!("{asset}_{}", room.material)
                );
            }
        } else {
            assert_eq!(
                notes::plate::value(&c.doc.transact()).unwrap().len(),
                PRESSURE_SIZE
            );
        }
    }
    println!("verified {} edited rooms after {waves} waves", edited.len());
    unloaded(server.port).await;
    if !drained {
        for room in edited {
            room.check_storage(&db).await;
        }
    }
}

async fn pressure_metrics(host: &str, port: u16, rooms: usize) {
    let text = reqwest::Client::new()
        .get(format!("http://{host}:{port}/metrics"))
        .header("x-collaboration-secret", SECRET)
        .send()
        .await
        .unwrap()
        .error_for_status()
        .unwrap()
        .text()
        .await
        .unwrap();
    let gauge = |name: &str| {
        let key = format!("capy_collaboration_{name} ");
        text.lines()
            .find_map(|s| s.strip_prefix(&key))
            .unwrap()
            .parse::<usize>()
            .unwrap()
    };
    assert_eq!(gauge("active_rooms"), rooms);
    assert_eq!(gauge("connections"), rooms + PRESSURE_ACTIVE);
    assert_eq!(gauge("store_failures_total"), 0);
    let swap = gauge("swap_bytes");
    println!(
        "rooms={rooms} rss_kib={} swap_kib={}",
        (gauge("memory_used_bytes") - swap) / 1024,
        swap / 1024
    );
}

fn pressure_latency(group: &str, mut values: Vec<u128>) {
    values.sort_unstable();
    let pct = |p| values[(values.len() * p as usize).div_ceil(100) - 1];
    println!(
        "group={group} n={} p50_us={} p95_us={} max_us={}",
        values.len(),
        pct(50),
        pct(95),
        pct(100)
    );
}

async fn pressure_wave(writers: &mut [Client], rooms: &[PressureRoom], wave: usize) {
    use futures::future::join_all;
    use std::time::Instant;
    let start = Instant::now();
    let results = join_all(writers.iter_mut().enumerate().map(|(i, client)| {
        let room = &rooms[i / 2];
        async move {
            let mut acks = Vec::new();
            for edit in 0..PRESSURE_EDITS {
                let update = if room.board {
                    let width = PRESSURE_BATCH + PRESSURE_EDITS - 1;
                    let first = PRESSURE_SIZE + (2 * wave + i % 2) * width;
                    if edit == 0 {
                        ink_update(client, first, PRESSURE_BATCH)
                    } else {
                        ink_update(client, first + PRESSURE_BATCH + edit - 1, 1)
                    }
                } else {
                    client.typed(if i % 2 == 0 { "a" } else { "b" })
                };
                let sent = Instant::now();
                client.send(5, &sync(2, &update)).await;
                assert_eq!(client.acked_count().await, 1);
                acks.push(sent.elapsed().as_micros());
                if edit + 1 < PRESSURE_EDITS {
                    tokio::time::sleep(Duration::from_millis(100)).await;
                }
            }
            let save = Instant::now();
            persisted(client, &format!("w{wave}p{i}")).await;
            (room.board, acks, save.elapsed().as_micros())
        }
    }))
    .await;
    let elapsed = start.elapsed().as_millis();
    for (client, room) in writers.iter_mut().zip(rooms.iter().flat_map(|r| [r, r])) {
        assert!(
            client.settle(|c| room.complete(c, wave + 1)).await,
            "converge {}",
            room.name
        );
    }
    println!("wave={} persisted_ms={elapsed}", wave + 1);
    let mut batch = Vec::new();
    let mut strokes = Vec::new();
    let mut notes = Vec::new();
    let mut saves = Vec::new();
    for (board, mut acks, save) in results {
        if board {
            batch.push(acks.remove(0));
            strokes.extend(acks);
        } else {
            notes.extend(acks);
        }
        saves.push(save);
    }
    pressure_latency("batch", batch);
    pressure_latency("stroke", strokes);
    pressure_latency("note", notes);
    pressure_latency("save", saves);
}

// Keep idle sockets answering heartbeats. Their documents can be dropped on
// the load generator once initial sync has been verified.
#[tokio::test]
async fn pressure_traffic() {
    pressure_ramp(None, false).await;
}

// On the last full step, hold updates on the original sockets across
// the idle interval. Compare the same burst with and without park-notes.patch.
#[tokio::test]
async fn pressure_resume() {
    pressure_ramp(None, true).await;
}

const RESUME_NOTES: usize = 16;

#[tokio::test]
async fn pressure_resume_check() {
    pressure_reopen(true).await;
    let env = env().expect("integration environment");
    let db = db(&env).await;
    let rooms = pressure_roster();
    let server = start(&env).await;
    let expected = format!("{}.resume", pressure_text());
    for room in rooms.iter().rev().filter(|r| !r.board).take(RESUME_NOTES) {
        room.check_storage(&db).await;
        let fresh = room
            .open_matching("127.0.0.1", server.port, |c| c.block_text() == expected)
            .await
            .unwrap();
        assert_eq!(
            notes::plate::value(&fresh.doc.transact()).unwrap().len(),
            PRESSURE_SIZE
        );
    }
    unloaded(server.port).await;
    println!("verified {RESUME_NOTES} resumed notes");
}

#[tokio::test]
async fn pressure_reconnect() {
    let delay = std::env::var("CAPY_BENCH_RECONNECT_MS")
        .unwrap()
        .parse()
        .unwrap();
    pressure_ramp(Some(Duration::from_millis(delay)), false).await;
}

fn pressure_idle(
    mut ws: WebSocketStream<MaybeTlsStream<TcpStream>>,
) -> tokio::task::JoinHandle<()> {
    tokio::spawn(async move {
        while let Some(message) = ws.next().await {
            assert!(
                !matches!(message.unwrap(), Ws::Close(_)),
                "idle peer closed"
            );
        }
    })
}

async fn pressure_ramp(reconnect: Option<Duration>, resume: bool) {
    use futures::stream;
    use std::time::Instant;
    let rooms = pressure_roster();
    let host = std::env::var("CAPY_BENCH_HOST").unwrap();
    let port = std::env::var("CAPY_BENCH_PORT").unwrap().parse().unwrap();
    let step: usize = std::env::var("CAPY_BENCH_STEP").unwrap().parse().unwrap();
    assert!(step > 0 && step.is_multiple_of(2));
    let mut held = Vec::new();
    if resume {
        assert_eq!(step, RESUME_NOTES * 2);
        assert!((rooms.len() - PRESSURE_ACTIVE).is_multiple_of(step));
    }
    let mut writers = Vec::new();
    for room in &rooms[..PRESSURE_ACTIVE] {
        for _ in 0..2 {
            writers.push(room.open(&host, port, 0).await.unwrap());
        }
    }
    let mut idle = Vec::new();
    let mut peers = Vec::new();
    let mut refused = [0usize; 2];
    let mut probes = rooms[PRESSURE_ACTIVE..].chunks_exact(2);
    let mut wave = 0;
    loop {
        let count = PRESSURE_ACTIVE + idle.len() + held.len();
        pressure_wave(&mut writers, &rooms, wave).await;
        wave += 1;
        tokio::time::sleep(Duration::from_millis(500)).await;
        pressure_metrics(&host, port, count).await;
        if refused != [0, 0] || count == rooms.len() {
            println!(
                "{}={count} refused_notes={} refused_boards={} waves={wave}",
                if reconnect.is_some() {
                    "before_rooms"
                } else {
                    "final_rooms"
                },
                refused[0],
                refused[1]
            );
            break;
        }
        // A fresh tab can touch swapped pages of an older, still-open
        // document. Use a different pair each time so it starts cold.
        if count > PRESSURE_ACTIVE {
            for room in probes.next().unwrap() {
                let at = Instant::now();
                let _peer = room.open(&host, port, 0).await.expect("held room");
                println!(
                    "held_board={} join_us={}",
                    room.board,
                    at.elapsed().as_micros()
                );
            }
        }
        let mut joins = stream::iter(&rooms[count..rooms.len().min(count + step)])
            .map(|room| {
                let host = &host;
                async move {
                    let start = Instant::now();
                    let joined = room.open(host, port, 0).await;
                    (room, joined, start.elapsed().as_micros())
                }
            })
            .buffered(4);
        let mut latencies = Vec::new();
        while let Some((room, client, latency)) = joins.next().await {
            let Some(client) = client else {
                refused[usize::from(room.board)] += 1;
                continue;
            };
            latencies.push(latency);
            if resume && !room.board && count + step == rooms.len() {
                let mut client = client;
                let update = client.typed("resume");
                held.push((client, update));
            } else {
                if reconnect.is_some() {
                    peers.push((room, client.doc));
                }
                idle.push(pressure_idle(client.ws));
            }
        }
        assert!(idle.iter().all(|task| !task.is_finished()));
        if !latencies.is_empty() {
            pressure_latency("open", latencies);
        }
    }
    if resume {
        assert_eq!(held.len(), RESUME_NOTES);
        assert_eq!(refused, [0, 0]);
        // A live provider renews its awareness even without edits.
        tokio::time::sleep(Duration::from_secs(4)).await;
        for (client, _) in &mut held {
            let state = awareness_update(client.id(), 1, r#"{"s":"AQ=="}"#);
            client.send(7, &state).await;
        }
        tokio::time::sleep(Duration::from_secs(4)).await;
        pressure_metrics(&host, port, rooms.len()).await;
        let results =
            futures::future::join_all(held.iter_mut().map(|(client, update)| async move {
                let start = Instant::now();
                client.send(5, &sync(2, update)).await;
                assert_eq!(client.acked_count().await, 1);
                let ack = start.elapsed().as_micros();
                persisted(client, "resume").await;
                (ack, start.elapsed().as_micros())
            }))
            .await;
        let (acks, saves) = results.into_iter().unzip();
        pressure_latency("resume_ack", acks);
        pressure_latency("resume_durable", saves);
        pressure_metrics(&host, port, rooms.len()).await;
        assert!(idle.iter().all(|task| !task.is_finished()));
    }
    for task in idle {
        task.abort();
    }

    if let Some(delay) = reconnect {
        // Stage one unsent wave without touching the sockets. On rejoin
        // only the sync handshake can deliver these edits to the server.
        let mut returning = Vec::new();
        for (i, mut client) in writers.into_iter().enumerate() {
            let room = &rooms[i / 2];
            if room.board {
                let width = PRESSURE_BATCH + PRESSURE_EDITS - 1;
                ink_update(
                    &mut client,
                    PRESSURE_SIZE + (2 * wave + i % 2) * width,
                    width,
                );
            } else {
                let text = if i % 2 == 0 { "a" } else { "b" };
                client.typed(&text.repeat(PRESSURE_EDITS));
            }
            returning.push((room, client.doc));
        }
        returning.append(&mut peers);
        reconnect_pressure(&host, port, delay, returning, wave).await;
    }
}

// Mirror reconnectDelay.ts's full jitter. A dropped socket and a room
// refused for memory each start their own backoff at attempt zero.
fn reconnect_wait(attempt: u32) -> Duration {
    jitter_below((1_000u64 << attempt.min(5)).min(30_000))
}

fn jitter_below(ceiling: u64) -> Duration {
    Duration::from_millis((uuid::Uuid::new_v4().as_u128() as u32 as u64) % ceiling)
}

async fn reconnect_pressure(
    host: &str,
    port: u16,
    delay: Duration,
    peers: Vec<(&PressureRoom, Doc)>,
    waves: usize,
) {
    use futures::future::join_all;
    use tokio::time::{Instant, sleep, sleep_until, timeout_at};

    // One common clock includes backoff and refused attempts. A client
    // that is still waiting at the cutoff must not disappear from totals.
    // A benchmark-only alternative to the normal socket jitter. Only
    // clean peers may be spread out. Both writers have unsent changes.
    let idle_spread = std::env::var_os("CAPY_BENCH_IDLE_SPREAD_MS").map(|value| {
        let ms: u64 = value.to_str().unwrap().parse().unwrap();
        assert!(ms > 0);
        ms
    });
    let start = Instant::now() + delay;
    let attempts = peers
        .into_iter()
        .enumerate()
        .map(|(i, (room, doc))| async move {
            let writer = i < 2 * PRESSURE_ACTIVE;
            let mut busy = 0;
            let mut closes = 0;
            let mut joined = None;
            let mut synced = None;
            let mut saved = None;
            let result = timeout_at(start + Duration::from_secs(90), async {
                let wait = match idle_spread {
                    Some(ms) if !writer => jitter_below(ms),
                    _ => reconnect_wait(0),
                };
                sleep_until(start + wait).await;
                let mut client = Client::open_at(host, port).await;
                client.doc = doc;
                // Keep even a read-only-so-far session's original client id.
                loop {
                    let token = token_offering(&room.name, &room.user, "write", client.id());
                    client
                        .send(
                            0,
                            &join_payload_as(
                                &room.name,
                                &token,
                                Some(client_protocol()),
                                client.id(),
                            ),
                        )
                        .await;
                    match pressure_admitted(&mut client).await {
                        Some(true) => break,
                        Some(false) => {
                            client.channel += 1;
                            busy += 1;
                            let wait = reconnect_wait(busy - 1);
                            match tokio::time::timeout(wait, pressure_frame(&mut client)).await {
                                Err(_) => continue,
                                Ok(None) => {}
                                Ok(Some(_)) => panic!("message after refusal"),
                            }
                        }
                        None => {}
                    }
                    closes += 1;
                    sleep(reconnect_wait(0)).await;
                    let mut next = Client::open_at(host, port).await;
                    next.doc = client.doc;
                    client = next;
                }
                joined = Some(start.elapsed().as_millis());
                let sv = client.doc.transact().state_vector().encode_v1();
                client.send(5, &sync(0, &sv)).await;
                // The retained document already contains the local edits. Wait
                // for the server's diff and acknowledgement of our own diff.
                let mut step2 = false;
                while !step2 || !client.inbox.iter().any(|m| m.kind == 6) {
                    let message = client.ws.next().await.unwrap().unwrap();
                    match message {
                        Ws::Binary(bytes) => {
                            let first = client.took(&bytes, 5).await;
                            step2 |= first.as_deref().is_some_and(|p| p.first() == Some(&1))
                                || client
                                    .inbox
                                    .iter()
                                    .any(|m| m.kind == 5 && m.payload.first() == Some(&1));
                        }
                        Ws::Ping(_) | Ws::Pong(_) => continue,
                        _ => panic!("unexpected reconnect message for peer {i}"),
                    }
                }
                assert_eq!(client.acked_count().await, 1);
                synced = Some(start.elapsed().as_millis());
                if writer {
                    persisted(&mut client, &format!("back{i}")).await;
                    saved = Some(start.elapsed().as_millis());
                }
                let task = pressure_idle(client.ws);
                (task, client.doc)
            })
            .await;
            let ms = |time: Option<u128>| time.map_or(-1, |v| v as i64);
            println!(
                "peer={i} board={} writer={writer} busy={busy} closes={closes} join_ms={} sync_ms={} save_ms={}",
                room.board,
                ms(joined),
                ms(synced),
                ms(saved)
            );
            if writer {
                assert!(saved.is_some(), "writer {i} did not persist");
            }
            result.ok()
        });
    let results = join_all(attempts).await;
    let connected = results.iter().flatten().count();
    assert!(
        results
            .iter()
            .flatten()
            .all(|(task, _)| !task.is_finished())
    );
    println!(
        "returned={connected} pending={} elapsed_ms={}",
        results.len() - connected,
        start.elapsed().as_millis()
    );
    for (task, _) in results.iter().flatten() {
        task.abort();
    }
    // The unmodified cold reader will check both writers' extra wave.
    println!(
        "final_rooms={} waves={}",
        results.len() - PRESSURE_ACTIVE,
        waves + 1
    );
}

// Linux only. Stop every peer at JOINED so the first peak excludes the
// server encoding the document for a client. Reset the high water mark
// before asking for the full state. The clients live in another process.
#[cfg(target_os = "linux")]
#[tokio::test]
async fn pressure_load_peaks() {
    use futures::future::join_all;

    let env = env().expect("integration environment");
    let rooms = pressure_roster();
    for board in [false, true] {
        let group: Vec<_> = rooms.iter().filter(|r| r.board == board).collect();
        assert!(group.len() > 16, "need a separate warm-up room");
        for width in [1, 2, 4, 8, 16] {
            let server = start(&env).await;
            let port = server.port;
            let proc = std::path::PathBuf::from(format!("/proc/{}", server.child.id()));
            let read = || {
                let status = std::fs::read_to_string(proc.join("status")).unwrap();
                let kib = |key: &str| {
                    status
                        .lines()
                        .find_map(|line| line.strip_prefix(key))
                        .unwrap()
                        .split_whitespace()
                        .next()
                        .unwrap()
                        .parse::<u64>()
                        .unwrap()
                };
                assert_eq!(kib("VmSwap:"), 0, "swapping invalidates RSS peaks");
                (kib("VmRSS:"), kib("VmHWM:"))
            };
            let reset = || std::fs::write(proc.join("clear_refs"), "5").unwrap();
            drop(group[16].open("127.0.0.1", port, 0).await.unwrap());
            unloaded(port).await;
            // Allow the spaced trim after the warm room unload.
            tokio::time::sleep(Duration::from_secs(7)).await;
            let (base, _) = read();
            reset();
            let batch = &group[..width];
            let mut clients = join_all(batch.iter().map(|room| async move {
                let mut client = Client::open(port).await;
                client
                    .join(&room.name, &token(&room.name, &room.user, "write"))
                    .await;
                assert!(pressure_admitted(&mut client).await.expect("join socket"));
                client
            }))
            .await;
            let (joined, load_peak) = read();
            reset();
            join_all(
                clients
                    .iter_mut()
                    .zip(batch)
                    .map(|(client, room)| async move {
                        let sv = client.doc.transact().state_vector().encode_v1();
                        client.send(5, &sync(0, &sv)).await;
                        assert!(client.settle(|c| room.complete(c, 0)).await);
                        assert_eq!(client.acked_count().await, 1);
                    }),
            )
            .await;
            let (synced, sync_peak) = read();
            tokio::time::sleep(Duration::from_secs(7)).await;
            assert_eq!(active_rooms(port).await, width as u64);
            let (held, _) = read();
            println!(
                "load_peak_kib board={board} width={width} base={base} load_peak={load_peak} joined={joined} sync_peak={sync_peak} synced={synced} held={held}"
            );
            drop(clients);
            unloaded(port).await;
        }
    }
}
