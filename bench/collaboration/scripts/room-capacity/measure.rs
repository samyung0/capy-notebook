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
        None,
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
    let (mut acks, _, _) = tokio::join!(reconnect, typing, pictures);
    #[cfg(target_os = "linux")]
    println!("server_cpu_ticks={}", cpu_ticks() - before);
    acks.sort();
    println!(
        "offline_acks={n} median_ms={} p95_ms={} max_ms={} mix_ms={}",
        acks[n / 2],
        acks[(n * 95).div_ceil(100) - 1],
        acks[n - 1],
        measure.elapsed().as_millis()
    );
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
