//! The children pass (`server.ts` childrenPass, `children.ts` adoptChildren):
//! a writer's update or an agent edit that wrote asset ids, film blocks' files
//! or `material_ref` ids makes those children the note's own. The room runs its passes one at a
//! time in update order (`room.rs`); this module asks the API and queues a
//! pass for a room that is not loaded here (it loads for the pass).

use std::time::Duration;

use notes::children::{ChildAnswer, ChildPlan};
use serde::Deserialize;
use serde_json::json;

use crate::app::Shared;
use crate::auth::RoomName;
use crate::observe::{Level, log};
use crate::room::{self, ChildPass, RoomCmd};

const ASSETS_PER_CALL: usize = 50;
const FILMS_PER_CALL: usize = 50;
const BLOCKS_PER_CALL: usize = 20;
const CALL_TIMEOUT: Duration = Duration::from_secs(15);
/// A pass memory refused waits this long before its room loads again,
/// doubling up to [DEFER_MOST] (final review I1).
const DEFER_FIRST: Duration = Duration::from_secs(5);
const DEFER_MOST: Duration = Duration::from_secs(60);

/// Queues a pass on `room`, loading the room as `actor` when it is not
/// loaded here (an agent edit's change, or its Undo's), as short-lived work
/// ([room::spawn_for_pass]).
pub fn queue(app: &Shared, room: &str, actor: &str, update: Vec<u8>) {
    let pass = ChildPass {
        actor: actor.to_owned(),
        update,
        notify: None,
        deferred: 0,
    };
    send(app, room, pass);
}

/// A pass whose room's load memory refused (the whole share full): its
/// write is committed, so it is never dropped (a restore it missed would
/// leave the note pointing at items in Trash). It is logged and queued
/// again after its wait, 5 s doubling to a minute, until a load is
/// admitted. Kept in this process only.
pub fn defer(app: &Shared, room: &str, mut pass: ChildPass) {
    pass.deferred += 1;
    let wait = DEFER_FIRST
        .saturating_mul(1 << (pass.deferred - 1).min(4))
        .min(DEFER_MOST);
    log(
        Level::Info,
        "children pass deferred: memory full",
        json!({ "deferred": pass.deferred, "room": room, "wait_ms": wait.as_millis() as u64 }),
    );
    let (app, room) = (app.clone(), room.to_owned());
    tokio::spawn(async move {
        tokio::time::sleep(wait).await;
        send(&app, &room, pass);
    });
}

fn send(app: &Shared, room: &str, pass: ChildPass) {
    let Some(name) = RoomName::parse(room) else {
        return;
    };
    let (app, room, actor) = (app.clone(), room.to_owned(), pass.actor.clone());
    tokio::spawn(async move {
        // A room that unloads between the lookup and the send is spawned again.
        let mut pass = Box::new(pass);
        for _ in 0..2 {
            let handle = app
                .rooms
                .get_or_spawn(&room, |id| room::spawn_for_pass(&app, &name, id, &actor));
            match handle.tx.send(RoomCmd::ChildPass(pass)).await {
                Ok(()) => return,
                Err(error) => match error.0 {
                    RoomCmd::ChildPass(back) => pass = back,
                    _ => return,
                },
            }
        }
    });
}

#[derive(Deserialize)]
struct Adopted {
    id: String,
    #[serde(rename = "sourceId", default)]
    source_id: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AdoptAnswer {
    assets: Vec<Adopted>,
    #[serde(default)]
    films: Vec<Adopted>,
    materials: Vec<Adopted>,
    storage_refused: bool,
    #[serde(default)]
    files_added: bool,
    #[serde(default)]
    dropped_assets: Vec<serde_json::Value>,
}

/// What the API answered a pass, what its writer is told (storage refused a
/// copy, and the films and pictures left out otherwise, the API's
/// `droppedAssets` as it sent them), and whether it made film files, which
/// every editor lists again.
#[derive(Debug, Default)]
pub struct Adoption {
    pub answer: ChildAnswer,
    pub refused: bool,
    pub files_added: bool,
    pub dropped: Vec<serde_json::Value>,
}

/// `adoptChildren`: the API makes each child the material's own (or says to
/// drop it), in batches of 50 assets, 50 films and 20 blocks.
pub async fn adopt(
    app: &Shared,
    material_id: &str,
    actor: &str,
    plan: &ChildPlan,
) -> Result<Adoption, String> {
    let mut out = Adoption::default();
    let mut film_ids: Vec<&String> = plan.films.iter().map(|film| &film.file_id).collect();
    film_ids.sort_unstable();
    film_ids.dedup();
    let calls = plan
        .asset_ids
        .len()
        .div_ceil(ASSETS_PER_CALL)
        .max(film_ids.len().div_ceil(FILMS_PER_CALL))
        .max(plan.blocks.len().div_ceil(BLOCKS_PER_CALL));
    let url = format!(
        "{}/internal/collaboration/materials/{}/children",
        app.config.api_url,
        crate::projection::urlencode(material_id)
    );
    for call in 0..calls {
        let assets: Vec<&String> = plan
            .asset_ids
            .iter()
            .skip(call * ASSETS_PER_CALL)
            .take(ASSETS_PER_CALL)
            .collect();
        let blocks: Vec<_> = plan
            .blocks
            .iter()
            .skip(call * BLOCKS_PER_CALL)
            .take(BLOCKS_PER_CALL)
            .collect();
        let films: Vec<&String> = film_ids
            .iter()
            .copied()
            .skip(call * FILMS_PER_CALL)
            .take(FILMS_PER_CALL)
            .collect();
        let mut body = json!({
            "actorUserId": actor,
            "assetIds": assets,
            "materials": blocks
                .iter()
                .map(|block| json!({ "copy": block.copy, "materialId": block.material_id }))
                .collect::<Vec<_>>(),
        });
        if !films.is_empty() {
            body["filmIds"] = json!(films);
        }
        let response = app
            .http
            .post(&url)
            .header("x-collaboration-secret", &app.config.secret)
            .json(&body)
            .timeout(CALL_TIMEOUT)
            .send()
            .await
            .map_err(|error| format!("children adoption failed: {error}"))?;
        let status = response.status();
        if !status.is_success() {
            let text = response.text().await.unwrap_or_default();
            let text: String = text.chars().take(500).collect();
            return Err(format!(
                "children adoption failed ({}): {text}",
                status.as_u16()
            ));
        }
        let result: AdoptAnswer = response
            .json()
            .await
            .map_err(|error| format!("children adoption answer: {error}"))?;
        for asset in result.assets {
            out.answer.assets.insert(asset.source_id, asset.id);
        }
        for film in result.films {
            let written = plan.films.iter().filter(|w| w.file_id == film.source_id);
            out.answer
                .films
                .extend(written.map(|w| (w.clone(), film.id.clone())));
        }
        for (index, material) in result.materials.into_iter().enumerate() {
            if let Some(block) = blocks.get(index) {
                out.answer
                    .blocks
                    .insert(block.block_id.clone(), material.id);
            }
        }
        out.refused |= result.storage_refused;
        out.files_added |= result.files_added;
        out.dropped.extend(result.dropped_assets);
    }
    Ok(out)
}
