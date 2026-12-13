// Appended to the server's rooms harness by run.sh.
#[tokio::test]
async fn capacity_mix() {
    use futures::future::join_all;
    use std::time::Instant;
    let env = env().expect("integration environment");
    let n: usize = std::env::var("CAPY_BENCH_ROOMS")
        .expect("room count")
        .parse()
        .unwrap();
    assert!(n > 0, "at least one room required");
    let budget = std::env::var("CAPY_BENCH_SHARE_BYTES").expect("share bytes");
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_MEMORY_SHARE_BYTES", &budget),
            ("COLLABORATION_MEMORY_RESERVE_BYTES", "268435456"),
            ("COLLABORATION_FOLD_MAX_ROWS", "2"),
        ],
    )
    .await;
    let port = server.port;
    // Linux /proc fields 14 and 15, in the units of getconf CLK_TCK.
    #[cfg(target_os = "linux")]
    let cpu_ticks = || {
        let stat = std::fs::read_to_string(format!("/proc/{}/stat", server.child.id())).unwrap();
        stat.rsplit_once(") ")
            .unwrap()
            .1
            .split_whitespace()
            .skip(11)
            .take(2)
            .map(|n| n.parse::<u64>().unwrap())
            .sum::<u64>()
    };
    let report = |phase: &'static str| async move {
        tokio::time::sleep(Duration::from_millis(150)).await;
        let stats = metrics_text(port).await;
        let gauge = |name: &str| {
            stats
                .lines()
                .find_map(|s| s.strip_prefix(name))
                .unwrap_or("absent")
        };
        println!(
            "phase={phase} rooms={} used_bytes={} swap_bytes={}",
            gauge("capy_collaboration_active_rooms "),
            gauge("capy_collaboration_memory_used_bytes "),
            gauge("capy_collaboration_swap_bytes ")
        );
    };
    println!("pid={} boards={n} share_bytes={budget}", server.child.id());
    report("idle").await;
    let mut peers = Vec::new();
    // A different writer and peer session in each room.
    for _ in 0..n {
        let (user, material, room) = canvas(&env).await;
        let a = Client::at_board(port, &room, &user).await;
        let b = Client::at_board(port, &room, &user).await;
        peers.push((user, material, room, a, b));
    }
    let (note_user, material) = note(&env, "base").await;
    let mut live = synced(
        port,
        &format!("material:{material}:schema:1"),
        &note_user,
        "base",
    )
    .await;
    // With the Go API, include two more material kinds and verify their
    // projected values after the burst.
    let mut items = if env.api.is_some() {
        let owner = user(&env).await;
        let set = flashcard_set(&env, &owner, None, &[("c1", "Cell", "unit of life")]).await;
        let room = format!("material:{set}:schema:1");
        let cards = set_writer(port, &room, &token(&room, &owner, "write"), 1).await;
        let quiz = quiz_material(&env, &owner, "private").await;
        let mut question = Client::open(port).await;
        let mut keys = Client::open(port).await;
        for (client, kind) in [(&mut question, "material"), (&mut keys, "keys")] {
            let name = format!("{kind}:{quiz}:schema:1");
            assert_eq!(
                client.joined(&name, &token(&name, &owner, "write")).await,
                1
            );
        }
        assert!(
            question
                .settle(|c| map_at(&c.doc, &["questions", "q1"]).is_some())
                .await
        );
        assert!(
            keys.settle(|c| map_at(&c.doc, &["keys", "q1-p"]).is_some())
                .await
        );
        Some((set, quiz, cards, question, keys))
    } else {
        None
    };
    report("open").await;
    let start = Instant::now();
    let mut backlogs = Vec::new();
    for (_, _, _, a, b) in &mut peers {
        a.draw("first", "affine:note", &[]).await;
        a.until(6).await.expect("first ACK");
        persisted(a, "first").await;
        a.leave(true).await;
        let value = "x".repeat(4000);
        backlogs.push(a.edited(|doc| {
            for i in 0..64 {
                draw_block(
                    doc,
                    &format!("offline{i}"),
                    "affine:note",
                    &[("prop:text", &value)],
                );
            }
        }));
        b.draw("other", "affine:note", &[]).await;
        b.until(6).await.expect("peer ACK");
    }
    println!(
        "offline_bytes={} setup_ms={}",
        backlogs[0].len(),
        start.elapsed().as_millis()
    );
    #[cfg(target_os = "linux")]
    let before = cpu_ticks();
    let measure = Instant::now();
    let reconnect = join_all(peers.iter_mut().zip(backlogs).map(
        |((user, _, room, a, b), update)| async move {
            assert_eq!(a.joined(room, &token(room, user, "write")).await, 1);
            a.send(5, &sync(2, &update)).await;
            a.until(6).await.expect("offline ACK");
            let elapsed = measure.elapsed().as_millis();
            assert!(
                b.settle(|c| c.board_blocks().len() == 68).await,
                "peer missed offline edit"
            );
            assert!(
                a.settle(|c| c.board_blocks().len() == 68).await,
                "writer missed peer edit"
            );
            persisted(a, "offline").await;
            elapsed
        },
    ));
    let typing = async {
        let mut acks = Vec::new();
        for _ in 0..20 {
            let at = Instant::now();
            live.type_text("a").await;
            live.until(6).await.expect("note ACK");
            acks.push(at.elapsed().as_micros());
            tokio::time::sleep(Duration::from_millis(10)).await;
        }
        acks.sort();
        println!(
            "note_acks=20 median_us={} p95_us={} max_us={}",
            acks[9], acks[18], acks[19]
        );
    };
    let pictures = join_all((0..2).map(|_| async {
        let (status, answer) = internal(
            port,
            "/internal/boards/question",
            &serde_json::json!({"picture":true}),
        )
        .await;
        println!(
            "picture_http={status} elapsed_ms={} code={}",
            measure.elapsed().as_millis(),
            answer["code"]
        );
        assert_eq!(status, 200, "{}", answer["message"]);
        assert!(answer["picture"].is_string());
    }));
    let item_edits = async {
        use yrs::Map;
        let Some((_, _, cards, question, keys)) = &mut items else {
            return;
        };
        cards
            .write(|doc| {
                let front = card_face(doc, "c1", "front").unwrap();
                front.insert(&mut doc.transact_mut(), 4, " wall");
            })
            .await;
        question
            .write(|doc| {
                let option = map_at(
                    doc,
                    &[
                        "questions",
                        "q1",
                        "parts",
                        "q1-p",
                        "answer",
                        "options",
                        "o0",
                    ],
                )
                .unwrap();
                let Some(yrs::Out::YText(text)) = option.get(&doc.transact(), "text") else {
                    panic!("option")
                };
                text.insert(&mut doc.transact_mut(), 7, " envelope");
            })
            .await;
        keys.write(|doc| {
            let correct = map_at(doc, &["keys", "q1-p", "correct"]).unwrap();
            let mut txn = doc.transact_mut();
            correct.remove(&mut txn, "o0");
            correct.insert(&mut txn, "o1", true);
        })
        .await;
        for c in [cards, question, keys] {
            c.until(6).await.expect("item ACK");
        }
        println!("item_acks=3 elapsed_ms={}", measure.elapsed().as_millis());
    };
    let (mut acks, _, _, _) = tokio::join!(reconnect, typing, pictures, item_edits);
    #[cfg(target_os = "linux")]
    println!("server_cpu_ticks={}", cpu_ticks() - before);
    acks.sort();
    println!(
        "offline_acks={n} median_ms={} p95_ms={} p99_ms={} max_ms={} mix_ms={}",
        acks[n / 2],
        acks[(n * 95).div_ceil(100) - 1],
        acks[(n * 99).div_ceil(100) - 1],
        acks[n - 1],
        measure.elapsed().as_millis()
    );
    if let Some((set, quiz, ..)) = &items {
        let db = db(&env).await;
        for id in [set, quiz] {
            let (status, body) = internal(
                port,
                &format!("/internal/materials/{id}/project"),
                &serde_json::json!({}),
            )
            .await;
            assert_eq!(status, 200, "{body}");
            let stored: serde_json::Value = db
                .query_one("SELECT content FROM materials WHERE id=$1", &[id])
                .await
                .unwrap()
                .get(0);
            let child = &stored["value"][0]["children"][0];
            if id == quiz {
                let answer = &child["question"]["parts"][0]["answer"];
                assert_eq!(answer["options"][0], "Nucleus envelope");
                assert_eq!(answer["correct"], serde_json::json!([1]));
            } else {
                assert_eq!(child["children"][0]["children"][0]["text"], "Cell wall");
            }
        }
        println!("items_projected_ms={}", measure.elapsed().as_millis());
    }
    drop(items);
    report("persisted").await;
    // On Linux, leave only a small room allowance and verify that a
    // refused new join does not displace the note's existing writer.
    if std::env::var_os("CAPY_BENCH_PRESSURE").is_some() {
        let mut extras = Vec::new();
        let mut refused = false;
        for _ in 0..128 {
            let (user, _, room) = canvas(&env).await;
            let mut c = Client::open(port).await;
            c.join(&room, &token(&room, &user, "write")).await;
            let Ws::Binary(bytes) = c.ws.next().await.unwrap().unwrap() else {
                panic!("expected a frame")
            };
            if c.took(&bytes, 1).await.is_none() {
                let message = c.until(2).await.expect("join refusal");
                assert_eq!(text_payload(&message), "collaboration-busy");
                refused = true;
                break;
            }
            let sv = c.doc.transact().state_vector().encode_v1();
            c.send(5, &sync(0, &sv)).await;
            assert!(c.settle(|p| p.board_blocks().len() >= 2).await);
            c.draw(
                "extra",
                "affine:note",
                &[("prop:text", &"p".repeat(128 * 1024))],
            )
            .await;
            c.until(6).await.expect("extra ACK");
            extras.push(c);
        }
        assert!(refused, "lower the share to exercise a refused load");
        live.type_text("still writable").await;
        live.until(6).await.expect("live note still writable");
        println!(
            "refused={refused} extra_rooms={} live_ack=true",
            extras.len()
        );
        report("pressure").await;
    }
    // Closing the last peer folds any remaining rows.
    let materials: Vec<_> = peers.iter().map(|p| p.1.clone()).collect();
    drop(peers);
    for material in &materials {
        assert!(log_folded(&env, material).await);
    }
    report("folded").await;
    println!(
        "folded={} base_bytes={}",
        n,
        board_base(&env, &materials[0]).await.len()
    );
}

// A loaded note writes through the room. A closed one writes and projects
// directly. Exercise both with the same alternating, constant-size edit.
#[tokio::test]
async fn agent_edits() {
    use std::time::Instant;
    let env = env().expect("integration environment");
    let server = start_configured(
        &env,
        env.api.as_deref(),
        &[
            ("COLLABORATION_MEMORY_SHARE_BYTES", "2684354560"),
            ("COLLABORATION_MEMORY_RESERVE_BYTES", "1134559232"),
        ],
    )
    .await;
    let port = server.port;
    let pid = server.child.id();
    let database = db(&env).await;
    let sample = |stage: &str| {
        #[cfg(target_os = "linux")]
        {
            let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
            let cpu: u64 = stat
                .rsplit_once(") ")
                .unwrap()
                .1
                .split_whitespace()
                .skip(11)
                .take(2)
                .map(|n| n.parse::<u64>().unwrap())
                .sum();
            let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
            let kb = |field: &str| {
                status
                    .lines()
                    .find_map(|line| line.strip_prefix(field))
                    .unwrap()
                    .split_whitespace()
                    .next()
                    .unwrap()
            };
            println!(
                "stage={stage} cpu_ticks={cpu} rss_kib={} peak_kib={} swap_kib={}",
                kb("VmRSS:"),
                kb("VmHWM:"),
                kb("VmSwap:")
            );
        }
        #[cfg(not(target_os = "linux"))]
        let _ = (pid, stage);
    };
    let words = ["word-a", "word-b"];
    for loaded in [false, true] {
        let mode = if loaded { "live" } else { "closed" };
        let paras: Vec<_> = (0..900)
            .map(|i| {
                let text = if i == 0 {
                    words[0].to_owned()
                } else {
                    "abcde ".repeat(300)
                };
                serde_json::json!({"type":"p","id":format!("p{i}"),"children":[{"text":text}]})
            })
            .collect();
        let (owner, mid) = note_with(&env, serde_json::Value::Array(paras)).await;
        let room = format!("material:{mid}:schema:1");
        let mut client = Some(synced(port, &room, &owner, words[0]).await);
        if !loaded {
            drop(client.take());
            unloaded(port).await;
        }
        let mut samples = vec![];
        sample(mode);
        for i in 0..21 {
            let next = words[(i + 1) % 2];
            let edit = serde_json::json!({
                "actorUserId":owner,
                "commands":[{"type":"replace_text","blockId":"p0","expectedText":words[i%2],"text":next}],
                "operation":{"id":format!("op_{mid}_{i}"),"requestHash":format!("h{i}"),"toolVersion":1},
                "room":room,
                "target":{"id":mid,"kind":"material"}
            });
            let start = Instant::now();
            let (code, receipt) = internal(port, "/internal/documents/edit", &edit).await;
            samples.push(start.elapsed().as_micros());
            assert_eq!(code, 200, "{receipt}");
            assert_eq!(receipt["effect"]["undo"]["status"], "available");
            if let Some(c) = client.as_mut() {
                assert!(c.settle(|c| c.block_text() == next).await);
            }
        }
        sample("edited");
        samples.sort();
        let rows = update_rows(&env, "material_yjs_updates", &mid).await;
        println!(
            "mode={mode} median_us={} p95_us={} rows={rows}",
            samples[10], samples[19]
        );
        if let Some(mut c) = client {
            persisted(&mut c, "agent").await;
            drop(c);
            unloaded(port).await;
        }
        if env.api.is_some() {
            let wait = Instant::now();
            loop {
                let current:bool = database.query_one("SELECT d.stored_version=d.projected_version AND m.content#>>'{value,0,children,0,text}'=$2 FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id WHERE m.id=$1",&[&mid,&words[1]]).await.unwrap().get(0);
                if current {
                    break;
                }
                assert!(
                    wait.elapsed() < Duration::from_secs(20),
                    "projection stalled for {mode}"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
            println!(
                "mode={mode} projected=true wait_ms={}",
                wait.elapsed().as_millis()
            );
        }
        // Verify the durable result and leave it folded.
        drop(synced(port, &room, &owner, words[1]).await);
        unloaded(port).await;
        assert!(log_folded(&env, &mid).await);
        sample("folded");
    }
}

// Cross both default fold thresholds without opening a room between writes.
#[tokio::test]
async fn agent_log() {
    use std::time::Instant;
    let env = env().expect("integration environment");
    let server = start_configured(&env, env.api.as_deref(), &[]).await;
    let port = server.port;
    let database = db(&env).await;
    for (size, batch) in [(6, 200), (16000, 20)] {
        let words = ["a".repeat(size), "b".repeat(size)];
        let (owner, mid) = note(&env, &words[0]).await;
        let room = format!("material:{mid}:schema:1");
        drop(synced(port, &room, &owner, &words[0]).await);
        unloaded(port).await;
        let mut times = Vec::new();
        let edits = 6 * batch;
        for i in 0..edits {
            let edit = serde_json::json!({
                "actorUserId":owner,
                "commands":[{"type":"replace_text","blockId":"b1","expectedText":words[i%2],"text":words[(i+1)%2]}],
                "operation":{"id":format!("op_{mid}_{i}"),"requestHash":format!("h{i}"),"toolVersion":1},
                "room":room,
                "target":{"id":mid,"kind":"material"}
            });
            let start = Instant::now();
            let (code, receipt) = internal(port, "/internal/documents/edit", &edit).await;
            times.push(start.elapsed().as_micros());
            assert_eq!(code, 200, "{receipt}");
            if times.len() == batch {
                let state = database
                    .query_one(
                        "SELECT log_rows::bigint, log_bytes, octet_length(state)
                     FROM material_yjs_documents WHERE material_id=$1",
                        &[&mid],
                    )
                    .await
                    .unwrap();
                let usage = std::process::Command::new("ps")
                    .args(["-p", &server.child.id().to_string(), "-o", "time=,rss="])
                    .output()
                    .unwrap();
                let first = times[0];
                times.sort_unstable();
                println!(
                    "size={size} edits={} rows={} log={} base={} first_us={first} median_us={} p95_us={} batch_ms={} cpu_and_rss_kib={}",
                    i + 1,
                    state.get::<_, i64>(0),
                    state.get::<_, i64>(1),
                    state.get::<_, i32>(2),
                    times[batch / 2],
                    times[batch * 95 / 100],
                    times.iter().sum::<u128>() / 1000,
                    String::from_utf8_lossy(&usage.stdout).trim()
                );
                times.clear();
            }
        }
        if env.api.is_some() {
            let wait = Instant::now();
            loop {
                let current: bool = database.query_one(
                    "SELECT d.stored_version=d.projected_version AND m.content#>>'{value,0,children,0,text}'=$2
                     FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id WHERE m.id=$1",
                    &[&mid, &words[edits % 2]],
                ).await.unwrap().get(0);
                if current {
                    break;
                }
                assert!(
                    wait.elapsed() < Duration::from_secs(20),
                    "projection stalled"
                );
                tokio::time::sleep(Duration::from_millis(20)).await;
            }
        }
        drop(synced(port, &room, &owner, &words[edits % 2]).await);
        unloaded(port).await;
        assert!(log_folded(&env, &mid).await);
    }
}

// Measure the server's actual folded Yrs state and persisted indexes. Match
// the number of distinct deleted map entries while varying payload length.
#[tokio::test]
async fn erased_canvas() {
    use yrs::Map as _;
    let env = env().expect("integration environment");
    let server = start_configured(&env, env.api.as_deref(), &[]).await;
    let database = db(&env).await;
    for size in [8, 512] {
        let (owner, mid, room) = canvas(&env).await;
        let mut client = Client::at_board(server.port, &room, &owner).await;
        let payload = "x".repeat(size);
        let snapshot = async |erased: usize| {
            let row = database
                .query_one(
                    "SELECT octet_length(state), octet_length(base_state_vector) +
                 octet_length(base_delete_set) + octet_length(base_indexes)
                 FROM material_yjs_documents WHERE material_id=$1",
                    &[&mid],
                )
                .await
                .unwrap();
            println!(
                "payload={size} erased={erased} state={} indexes={}",
                row.get::<_, i32>(0),
                row.get::<_, i32>(1)
            );
        };
        snapshot(0).await;
        for batch in 0..8 {
            let ids: Vec<_> = (0..256).map(|i| format!("b{batch}_{i:04}")).collect();
            let added = client.edited(|doc| {
                for id in &ids {
                    draw_block(doc, id, "affine:note", &[("prop:text", &payload)]);
                }
            });
            client.stored(&added, &format!("added{batch}")).await;
            let removed = client.edited(|doc| {
                let blocks = doc.get_or_insert_map("blocks");
                let mut txn = doc.transact_mut();
                for id in &ids {
                    blocks.remove(&mut txn, id);
                }
            });
            client.stored(&removed, &format!("removed{batch}")).await;
            if batch == 0 || batch == 7 {
                drop(client);
                unloaded(server.port).await;
                assert!(log_folded(&env, &mid).await);
                snapshot((batch + 1) * 256).await;
                client = Client::at_board(server.port, &room, &owner).await;
                assert_eq!(client.board_blocks().len(), 2);
            }
        }
    }
}

// Sample only the collaboration process. The peers, stroke generator and DB
// run separately. Stage snapshots include any resident allocator slack.
fn server_usage(pid: u32) -> (u64, String) {
    let ps = std::process::Command::new("ps")
        .args(["-p", &pid.to_string(), "-o", "rss=,time="])
        .output()
        .unwrap();
    let text = std::str::from_utf8(&ps.stdout).unwrap();
    let mut fields = text.split_whitespace();
    (
        fields.next().unwrap().parse().unwrap(),
        fields.next().unwrap().to_owned(),
    )
}

async fn with_rss_peak(pid: u32, work: impl std::future::Future<Output = ()>) -> u64 {
    tokio::pin!(work);
    let mut peak = 0;
    loop {
        peak = peak.max(server_usage(pid).0);
        tokio::select! {
            () = &mut work => return peak,
            _ = tokio::time::sleep(Duration::from_millis(15)) => {}
        }
    }
}

#[tokio::test]
async fn pen_room() {
    pen_session(1).await;
}

#[tokio::test]
async fn pen_burst() {
    pen_session(50).await;
}

async fn pen_session(group: usize) {
    use std::io::Read as _;
    use yrs::Map as _;
    let env = env().expect("integration environment");
    let server = start(&env).await;
    let pid = server.child.id();
    let (owner, mid, room) = canvas(&env).await;
    let mut client = Client::at_board(server.port, &room, &owner).await;
    let root = std::path::Path::new(env!("CARGO_MANIFEST_DIR")).join("../../..");
    let output = std::process::Command::new(root.join("node_modules/.bin/tsx"))
        .current_dir(&root)
        .args([
            "bench/collaboration/scripts/pen-points-heap.ts",
            "1.1",
            "room",
            &client.id().to_string(),
            &group.to_string(),
        ])
        .output()
        .unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );
    let mut frames = output.stdout.as_slice();
    let mut bytes = 0;
    let database = db(&env).await;
    let snapshot = async |stage: &str, strokes: usize, sent: usize| {
        let row = database
            .query_one(
                "SELECT octet_length(state), log_rows, log_bytes, octet_length(base_state_vector) +
             octet_length(base_delete_set) + octet_length(base_indexes)
             FROM material_yjs_documents WHERE material_id=$1",
                &[&mid],
            )
            .await
            .unwrap();
        let (rss, cpu) = server_usage(pid);
        println!(
            "stage={stage} strokes={strokes} sent={sent} base={} rows={} log={} indexes={} rss_kib={rss} cpu={cpu}",
            row.get::<_, i32>(0),
            row.get::<_, i32>(1),
            row.get::<_, i64>(2),
            row.get::<_, i32>(3)
        );
    };
    snapshot("open", 0, 0).await;
    let peak = with_rss_peak(pid, async {
        for batch in 1..=6000 / group {
            let mut len = [0; 4];
            frames.read_exact(&mut len).unwrap();
            let (update, rest) = frames.split_at(u32::from_le_bytes(len) as usize);
            frames = rest;
            bytes += update.len();
            client.send(5, &sync(2, update)).await;
            client.until(6).await.expect("ink ACK");
            if batch * group % 1000 == 0 {
                persisted(&mut client, &format!("ink{batch}")).await;
                snapshot("draw", batch * group, bytes).await;
            }
        }
        assert!(frames.is_empty());
        drop(client);
        unloaded(server.port).await;
        assert!(log_folded(&env, &mid).await);
    })
    .await;
    println!("draw_close_peak_kib={peak}");
    snapshot("folded", 6000, bytes).await;
    let reopen = async |port| {
        let mut reader = Client::at_board(port, &room, &owner).await;
        assert!(
            reader
                .settle(|c| {
                    map_at(&c.doc, &["blocks", "surface", "prop:elements", "value"])
                        .is_some_and(|m| m.len(&c.doc.transact()) == 6000)
                })
                .await
        );
        reader
    };
    let reader = reopen(server.port).await;
    snapshot("reopen", 6000, bytes).await;
    drop(reader);
    unloaded(server.port).await;
    drop(server);
    // A fresh server isolates the cost of loading the saved board from
    // allocations its earlier drawing and folding left resident.
    let fresh = start(&env).await;
    let before = server_usage(fresh.child.id()).0;
    let _reader = reopen(fresh.port).await;
    let after = server_usage(fresh.child.id()).0;
    println!("cold_idle_kib={before} cold_open_kib={after}");
}

// The same small change in a large note. Observe the fold while the live
// document still exists, and after the last writer leaves.
#[tokio::test]
async fn dirty_note() {
    let env = env().expect("integration environment");
    for live in [false, true] {
        let server = start_collecting(
            &env,
            &[(
                "COLLABORATION_FOLD_MAX_ROWS",
                if live { "1" } else { "1000" },
            )],
        )
        .await;
        let pid = server.child.id();
        let blocks: Vec<_> = (0..4000)
            .map(|i| {
                serde_json::json!({
                    "type":"p", "id":format!("p{i}"), "children":[{"text":"a".repeat(300)}]
                })
            })
            .collect();
        let (owner, mid) = note_with(&env, serde_json::Value::Array(blocks)).await;
        let room = format!("material:{mid}:schema:1");
        let mut writer = Some(synced(server.port, &room, &owner, &"a".repeat(300)).await);
        // Give the counted session a prior window to acknowledge. An
        // unacknowledged writer deliberately prevents collection.
        if live {
            let c = writer.as_mut().unwrap();
            c.type_text("a").await;
            c.until(6).await.expect("first ack");
            persisted(c, "prior").await;
            assert!(log_folded(&env, &mid).await);
            c.ack_all().await;
        }
        let (open, cpu) = server_usage(pid);
        let peak = with_rss_peak(pid, async {
            let c = writer.as_mut().unwrap();
            c.type_text("!").await;
            c.until(6).await.expect("ack");
            persisted(c, "dirty").await;
            if !live {
                c.leave(false).await;
                drop(writer.take());
                unloaded(server.port).await;
            }
            assert!(log_folded(&env, &mid).await);
            assert!(collected_window(&env, &mid).await > 0);
            if let Some(c) = writer.as_mut() {
                c.type_text("?").await;
                c.until(6).await.expect("ack after guard");
            }
        })
        .await;
        let (end, after) = server_usage(pid);
        println!("live={live} open_kib={open} peak_kib={peak} end_kib={end} cpu={cpu}..{after}");
        drop(writer);
        unloaded(server.port).await;
        let expected = "a".repeat(300) + if live { "a!?" } else { "!" };
        drop(synced(server.port, &room, &owner, &expected).await);
    }
}

#[tokio::test]
async fn agent_batch() {
    use std::time::Instant;
    let env = env().expect("integration environment");
    let server = start(&env).await;
    let db = db(&env).await;
    let port = server.port;
    for width in [1, 8, 8, 1, 1, 8] {
        let blocks: Vec<_> = (0..900)
            .map(|i| {
                let text = if i < 8 {
                    "old".to_string()
                } else {
                    "abcde ".repeat(300)
                };
                serde_json::json!({"type":"p","id":format!("p{i}"),"children":[{"text":text}]})
            })
            .collect();
        let (user, mid) = note_with(&env, serde_json::Value::Array(blocks)).await;
        let room = format!("material:{mid}:schema:1");
        drop(synced(port, &room, &user, "old").await);
        unloaded(port).await;
        let initial = stored_version(&env, &mid).await;
        let commands: Vec<_> = (0..8)
            .map(|i| {
                serde_json::json!({
                    "type":"replace_text", "blockId":format!("p{i}"),
                    "expectedText":"old", "text":"new"
                })
            })
            .collect();
        let mut last = None;
        let start = Instant::now();
        for (i, group) in commands.chunks(width).enumerate() {
            let edit = note_edit(
                &user,
                &mid,
                &format!("e{i}_{mid}"),
                serde_json::json!(group),
            );
            let (code, receipt) = internal(port, "/internal/documents/edit", &edit).await;
            assert_eq!(code, 200, "{receipt}");
            assert_eq!(receipt["effect"]["undo"]["status"], "available");
            last = Some(receipt);
        }
        let elapsed = start.elapsed();
        let version = stored_version(&env, &mid).await;
        assert_eq!(version - initial, (8 / width) as i64);
        println!(
            "commands_per_call={width} writes={} elapsed_us={}",
            version - initial,
            elapsed.as_micros()
        );
        let check = async |expected: &str| {
            if env.api.is_some() {
                let row = db.query_one(
                    "SELECT d.stored_version=d.projected_version, m.content->'value'
                     FROM material_yjs_documents d JOIN materials m ON m.id=d.material_id WHERE m.id=$1", &[&mid]
                ).await.unwrap();
                assert!(row.get::<_, bool>(0));
                let value: serde_json::Value = row.get(1);
                for i in 0..8 {
                    assert_eq!(value[i]["children"][0]["text"], expected);
                }
            }
        };
        check("new").await;
        if width == 8 {
            let (status, answer) = internal(
                port,
                "/internal/documents/undo",
                &undo_step(&user, &format!("u_{mid}"), &mid, &last.unwrap()),
            )
            .await;
            assert_eq!(status, 200, "{answer}");
            check("old").await;
        }
    }
}

// A compacted offline stroke. The binary point layout matches strokePoints.ts.
// pen_burst covers the editor's intermediate replacements separately.
fn ink_update(client: &mut Client, first: usize, count: usize) -> Vec<u8> {
    use yrs::Map as _;
    client.edited(|doc| {
        let elements = map_at(doc, &["blocks", "surface", "prop:elements", "value"]).unwrap();
        let mut points = vec![2, 0, 0, 0];
        for i in 0..41 {
            points.extend_from_slice(&(2.0 + i as f32).to_le_bytes());
            points.extend_from_slice(&(2.0 + (i % 11) as f32).to_le_bytes());
        }
        let mut txn = doc.transact_mut();
        for i in first..first + count {
            let id = format!("stroke-{i}");
            let stroke = elements.insert(&mut txn, id.clone(), yrs::MapPrelim::default());
            stroke.insert(&mut txn, "id", id);
            stroke.insert(&mut txn, "index", format!("a{i}"));
            stroke.insert(&mut txn, "type", "brush");
            stroke.insert(&mut txn, "color", "#1f2937");
            stroke.insert(&mut txn, "lineWidth", 4);
            stroke.insert(&mut txn, "rotate", 0);
            stroke.insert(&mut txn, "seed", i as i32);
            stroke.insert(
                &mut txn,
                "xywh",
                format!("[{}, {},44,14]", i % 50 * 44, i / 50 * 14),
            );
            stroke.insert(&mut txn, "points", yrs::Any::Buffer(points.clone().into()));
        }
    })
}

type InkRoom = (String, String, String);
const INK_SEED: usize = 1000;

async fn seed_ink(env: &Env, n: usize, seeder: Server) -> Vec<InkRoom> {
    let mut rooms = Vec::new();
    for _ in 0..n {
        let (user, mid, room) = canvas(env).await;
        let mut c = Client::at_board(seeder.port, &room, &user).await;
        assert_eq!(c.acked_count().await, 1); // Initial sync step 2.
        let bytes = ink_update(&mut c, 0, INK_SEED);
        c.send(5, &sync(2, &bytes)).await;
        c.until(6).await.expect("seed ACK");
        persisted(&mut c, "seed").await;
        rooms.push((user, mid, room));
    }
    // A room leaves the registry before its final fold finishes.
    unloaded(seeder.port).await;
    for (_, mid, _) in &rooms {
        assert!(log_folded(env, mid).await);
    }
    rooms
}

#[cfg(target_os = "linux")]
#[tokio::test]
async fn ink_mix() {
    use futures::future::join_all;
    use std::time::Instant;
    use yrs::Map as _;
    const SEED: usize = INK_SEED;
    const ROUNDS: usize = 15;
    let env = env().expect("integration environment");
    let n: usize = std::env::var("CAPY_BENCH_ROOMS").unwrap().parse().unwrap();
    assert!(n >= 3 && n % 3 == 0);
    let budget = std::env::var("CAPY_BENCH_SHARE_BYTES").unwrap();
    let config = [
        ("COLLABORATION_MEMORY_SHARE_BYTES", budget.as_str()),
        ("COLLABORATION_MEMORY_RESERVE_BYTES", "268435456"),
    ];
    let launch = || start_configured(&env, env.api.as_deref(), &config);
    let rooms = seed_ink(&env, n, launch().await).await;
    let server = launch().await;
    let pid = server.child.id();
    let report = |stage: &str| {
        let status = std::fs::read_to_string(format!("/proc/{pid}/status")).unwrap();
        let field = |name: &str| {
            status
                .lines()
                .find_map(|s| s.strip_prefix(name))
                .unwrap()
                .split_whitespace()
                .next()
                .unwrap()
                .parse::<u64>()
                .unwrap()
        };
        let stat = std::fs::read_to_string(format!("/proc/{pid}/stat")).unwrap();
        let cpu: u64 = stat
            .rsplit_once(") ")
            .unwrap()
            .1
            .split_whitespace()
            .skip(11)
            .take(2)
            .map(|n| n.parse::<u64>().unwrap())
            .sum();
        println!(
            "stage={stage} pid={pid} boards={n} cpu_ticks={cpu} rss_kib={} hwm_kib={} swap_kib={}",
            field("VmRSS:"),
            field("VmHWM:"),
            field("VmSwap:")
        );
    };
    let holds = |c: &Client, count| {
        map_at(&c.doc, &["blocks", "surface", "prop:elements", "value"])
            .is_some_and(|m| m.len(&c.doc.transact()) as usize == count)
    };
    report("idle");
    let mut clients = Vec::new();
    for (i, (user, _, room)) in rooms.iter().enumerate() {
        let mut c = Client::at_board(server.port, room, user).await;
        assert!(c.settle(|c| holds(c, SEED)).await);
        assert_eq!(c.acked_count().await, 1); // Initial sync step 2.
        if i % 3 == 2 {
            // A returning writer needs a persisted session before going offline.
            let first = ink_update(&mut c, SEED, 1);
            c.send(5, &sync(2, &first)).await;
            c.until(6).await.expect("first ACK");
            persisted(&mut c, "first").await;
        }
        clients.push(c);
    }
    assert_eq!(active_rooms(server.port).await as usize, n);
    report("open");
    // Equal cohorts stay idle, draw live, or catch up on the same socket.
    let width = |i: usize| [0, 1, 50][i % 3];
    let mut acks = [Vec::new(), Vec::new()];
    for round in 0..ROUNDS {
        let mut pending = Vec::new();
        for (i, c) in clients
            .iter_mut()
            .enumerate()
            .filter(|(i, _)| width(*i) != 0)
        {
            let (user, _, room) = &rooms[i];
            let group = width(i);
            let rejoin = round == 0 && group == 50;
            if rejoin {
                c.leave(true).await;
            }
            let update = ink_update(c, SEED + usize::from(group == 50) + round * group, group);
            pending.push(async move {
                let start = Instant::now();
                if rejoin {
                    assert_eq!(c.joined(room, &token(room, user, "write")).await, 1);
                }
                c.send(5, &sync(2, &update)).await;
                // A rejoin also answers the server's step 1. Its ACK may
                // share a frame with the acknowledgement for this edit.
                let expected = 1 + u64::from(rejoin);
                assert_eq!(c.acked_total(expected).await, expected);
                let us = start.elapsed().as_micros();
                if round % 3 == 2 {
                    persisted(c, &format!("round{round}")).await;
                }
                (group, us)
            });
        }
        for (group, us) in join_all(pending).await {
            acks[usize::from(group == 50)].push(us);
        }
    }
    report("persisted");
    // Let the previous checkpoint's fold settle, then check a simultaneous
    // fresh join on each busy board while the original writers remain.
    tokio::time::sleep(Duration::from_secs(1)).await;
    let ids = rooms
        .iter()
        .skip(2)
        .step_by(3)
        .map(|(_, id, _)| id.as_str())
        .collect::<Vec<_>>();
    let stats = db(&env).await.query_one(
        "SELECT sum(log_bytes)::bigint, sum(octet_length(state)) FROM material_yjs_documents WHERE material_id=ANY($1)",
        &[&ids],
    ).await.unwrap();
    println!(
        "rejoined_log_bytes={} rejoined_base_bytes={}",
        stats.get::<_, i64>(0),
        stats.get::<_, i64>(1)
    );
    for (group, mut samples) in [1, 50].into_iter().zip(acks) {
        let first = *samples[..n / 3].iter().max().unwrap();
        samples.sort();
        println!(
            "group={group} first_max_us={first} p50_us={} p95_us={} max_us={}",
            samples[samples.len() / 2],
            samples[(samples.len() * 95).div_ceil(100) - 1],
            samples.last().unwrap()
        );
    }
    let start = Instant::now();
    let mut joins = join_all(
        rooms
            .iter()
            .skip(2)
            .step_by(3)
            .map(|(user, _, room)| async {
                let mut c = Client::at_board(server.port, room, user).await;
                assert!(c.settle(|c| holds(c, SEED + 1 + ROUNDS * 50)).await);
                start.elapsed().as_micros()
            }),
    )
    .await;
    joins.sort();
    println!(
        "join_p50_us={} join_max_us={}",
        joins[joins.len() / 2],
        joins.last().unwrap()
    );
    report("joined");
    drop(clients);
    unloaded(server.port).await;
    for (_, mid, _) in &rooms {
        assert!(log_folded(&env, mid).await);
    }
    report("closed");
    drop(server);
    let reader = launch().await;
    for (i, (user, _, room)) in rooms.iter().enumerate() {
        let mut c = Client::at_board(reader.port, room, user).await;
        assert!(
            c.settle(|c| holds(c, SEED + usize::from(width(i) == 50) + ROUNDS * width(i)))
                .await,
            "{room}"
        );
    }
    unloaded(reader.port).await;
}

// Split-host run. Only the WebSocket workload runs on the load generator.
// Seed a disposable database once and use a fresh clone for each comparison.
const LIVE_STROKES: usize = 50;
const CATCH_UP: usize = 15;
const BURST: usize = 50;

fn ink_roster() -> Vec<InkRoom> {
    let path = std::env::var("CAPY_BENCH_ROSTER").unwrap();
    let mut rooms: Vec<InkRoom> = serde_json::from_slice(&std::fs::read(path).unwrap()).unwrap();
    let n = std::env::var("CAPY_BENCH_ROOMS")
        .unwrap()
        .parse::<usize>()
        .unwrap();
    assert!(n >= 3 && n.is_multiple_of(3) && n <= rooms.len());
    rooms.truncate(n);
    rooms
}

#[tokio::test]
async fn ink_seed() {
    let env = env().expect("integration environment");
    let path = std::env::var("CAPY_BENCH_ROSTER").unwrap();
    let n = std::env::var("CAPY_BENCH_ROOMS").unwrap().parse().unwrap();
    let rooms = seed_ink(&env, n, start(&env).await).await;
    std::fs::write(path, serde_json::to_vec(&rooms).unwrap()).unwrap();
}

fn ink_count(doc: &Doc) -> usize {
    use yrs::Map as _;
    map_at(doc, &["blocks", "surface", "prop:elements", "value"])
        .map_or(0, |m| m.len(&doc.transact()) as usize)
}

// A fresh reader, after the measured server has folded and stopped.
#[tokio::test]
async fn ink_check() {
    let env = env().expect("integration environment");
    let server = start(&env).await;
    for (i, (user, mid, room)) in ink_roster().into_iter().enumerate() {
        assert!(log_folded(&env, &mid).await, "{mid}");
        let expected = INK_SEED + [0, LIVE_STROKES, 1 + BURST * CATCH_UP][i % 3];
        let mut c = Client::at_board(server.port, &room, &user).await;
        assert!(c.settle(|c| ink_count(&c.doc) == expected).await, "{room}");
    }
    unloaded(server.port).await;
}

#[tokio::test]
async fn ink_traffic() {
    use futures::{future::join_all, stream};
    use std::time::Instant;
    let host = std::env::var("CAPY_BENCH_HOST").unwrap();
    let port = std::env::var("CAPY_BENCH_PORT").unwrap().parse().unwrap();
    let rooms = ink_roster();
    let open = Instant::now();
    let mut clients = stream::iter(rooms.iter().enumerate())
        .map(|(i, (user, _, room))| {
            let host = &host;
            async move {
                let mut c = Client::open_at(host, port).await;
                assert_eq!(c.joined(room, &token(room, user, "write")).await, 1);
                assert!(c.settle(|c| ink_count(&c.doc) == INK_SEED).await);
                assert_eq!(c.acked_count().await, 1);
                if i % 3 == 2 {
                    let first = ink_update(&mut c, INK_SEED, 1);
                    c.send(5, &sync(2, &first)).await;
                    assert_eq!(c.acked_count().await, 1);
                    persisted(&mut c, "first").await;
                }
                c
            }
        })
        .buffered(6)
        .collect::<Vec<_>>()
        .await;
    println!(
        "open_ms={} rooms={}",
        open.elapsed().as_millis(),
        rooms.len()
    );

    // Independent writers. The live tabs continue drawing while the other
    // rooms process their backlogs, without a barrier between updates.
    let start = Instant::now();
    let results = join_all(
        clients
            .iter_mut()
            .enumerate()
            .filter(|(i, _)| i % 3 != 0)
            .map(|(i, c)| {
                let (user, _, room) = &rooms[i];
                async move {
                    let busy = i % 3 == 2;
                    let (width, rounds) = if busy {
                        (BURST, CATCH_UP)
                    } else {
                        (1, LIVE_STROKES)
                    };
                    if busy {
                        c.leave(true).await;
                    }
                    let mut acks = Vec::new();
                    for r in 0..rounds {
                        let update = ink_update(c, INK_SEED + usize::from(busy) + r * width, width);
                        let rejoin = busy && r == 0;
                        let sent = Instant::now();
                        if rejoin {
                            assert_eq!(c.joined(room, &token(room, user, "write")).await, 1);
                        }
                        c.send(5, &sync(2, &update)).await;
                        // Count the reconnect step 2 as well as the explicit update.
                        let expected = 1 + u64::from(rejoin);
                        assert_eq!(c.acked_total(expected).await, expected);
                        acks.push(sent.elapsed().as_micros());
                        if busy && r % 3 == 2 {
                            persisted(c, &format!("batch{r}")).await;
                        } else if !busy && r + 1 < rounds {
                            tokio::time::sleep(Duration::from_millis(100)).await;
                        }
                    }
                    if !busy {
                        persisted(c, "live").await;
                    }
                    (busy, acks, start.elapsed().as_millis())
                }
            }),
    )
    .await;
    for group in [false, true] {
        let mut samples = Vec::new();
        let mut first = 0;
        let mut done = 0;
        for (busy, acks, ms) in &results {
            if *busy == group {
                first = first.max(acks[0]);
                samples.extend_from_slice(acks);
                done = done.max(*ms);
            }
        }
        samples.sort_unstable();
        let pct = |n: usize| samples[(samples.len() * n).div_ceil(100) - 1];
        println!(
            "busy={group} samples={} first_max_us={first} p50_us={} p95_us={} p99_us={} max_us={} persisted_ms={done}",
            samples.len(),
            pct(50),
            pct(95),
            pct(99),
            samples.last().unwrap()
        );
    }
}
