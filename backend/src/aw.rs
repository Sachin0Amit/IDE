// Awareness glue: thin helpers over `yrs::sync::awareness` plus the
// yjs-compatible cursor JSON that agent/bot peers publish so the browser
// (which parses them with `Y.createRelativePositionFromJSON`) can render
// their cursors exactly like a human's.

use serde_json::{json, Value};
use yrs::sync::awareness::{Awareness, AwarenessUpdate};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::Encode;
use yrs::{Assoc, Doc, IndexedSequence, Text, Transact};

/// Apply a raw awareness frame (prefix byte already stripped) coming from a
/// browser client. Returns false when the frame was malformed or attempts to
/// overwrite the awareness instance's own local client id.
pub fn aw_apply_frame(aw: &Awareness, bytes: &[u8]) -> bool {
    match AwarenessUpdate::decode_v1(bytes) {
        Ok(update) => {
            if update.clients.contains_key(&aw.client_id()) {
                return false;
            }
            aw.apply_update(update).is_ok()
        }
        Err(_) => false,
    }
}

/// Encode the current states of the given clients into the wire format.
/// Clients whose state is absent/removed are skipped (mirrors
/// `encodeAwarenessUpdate(awareness, states.keys())` in the Node server).
pub fn aw_encode(aw: &Awareness, clients: &[u64]) -> Option<Vec<u8>> {
    let known: Vec<u64> = aw
        .iter()
        .filter(|(_, st)| st.data.is_some())
        .map(|(cid, _)| cid)
        .collect();
    let wanted: Vec<u64> = clients
        .iter()
        .copied()
        .filter(|c| known.contains(c))
        .collect();
    aw.update_with_clients(wanted).ok().map(|u| u.encode_v1())
}

/// Full snapshot of every live state (sent to newly connected sockets).
pub fn aw_snapshot(aw: &Awareness) -> Option<Vec<u8>> {
    let clients: Vec<u64> = aw
        .iter()
        .filter(|(_, st)| st.data.is_some())
        .map(|(cid, _)| cid)
        .collect();
    if clients.is_empty() {
        return None;
    }
    aw.update_with_clients(clients).ok().map(|u| u.encode_v1())
}

/// Removal broadcast for a client (clock+1 with a JSON `null` payload), sent
/// when a socket disconnects or an agent/bot is destroyed.
pub fn aw_remove_broadcast(aw: &Awareness, client_id: u64) -> Option<Vec<u8>> {
    if aw.meta(client_id).is_none() {
        return None;
    }
    aw.remove_state(client_id);
    aw.update_with_clients([client_id]).ok().map(|u| u.encode_v1())
}

/// Node `setLocalStateField` equivalent: read-modify-write of the owner's
/// own state with a fresh clock. `value` of `Value::Null` keeps the key
/// present with a null value, matching the JS behaviour.
pub fn aw_set_field(aw: &Awareness, field: &str, value: Value) {
    let current: Value = aw
        .state::<Value>(aw.client_id())
        .unwrap_or_else(|| json!({}));
    let mut next = if current.is_object() {
        current
    } else {
        json!({})
    };
    if let Some(obj) = next.as_object_mut() {
        obj.insert(field.to_string(), value);
    }
    aw.set_local_state_raw(next.to_string());
}

/// Build the yjs-compatible relative-position JSON for a byte offset inside
/// `file:<path>` against an explicit `Doc`.
pub fn cursor_json_for_doc(doc: &Doc, file: &str, index: u32) -> Value {
    let tname = format!("file:{}", file);
    let text = doc.get_or_insert_text(tname.clone());
    let mut txn = doc.transact_mut();
    let len = text.len(&txn);
    let idx = index.min(len);
    match text.sticky_index(&mut txn, idx, Assoc::After) {
        Some(sticky) => match sticky.id() {
            Some(id) => json!({
                "tname": tname,
                "item": { "client": id.client, "clock": id.clock },
                "assoc": 0,
            }),
            None => json!({ "tname": tname, "assoc": 0 }),
        },
        None => json!({ "tname": tname, "assoc": 0 }),
    }
}

/// Build the yjs-compatible relative-position JSON for a character offset
/// inside `file:<path>` (assoc 0, exactly what the Node server produced via
/// `Y.createRelativePositionFromTypeIndex` + `Y.relativePositionToJSON`).
pub fn cursor_json(aw: &Awareness, file: &str, index: u32) -> Value {
    cursor_json_for_doc(aw.doc(), file, index)
}

/// Parse a live state into a presence entry, or None when there is no user.
pub fn presence_from_state(state: &Value, room_doc_client_id: u64) -> Option<Value> {
    let user = state.get("user")?;
    if user.is_null() {
        return None;
    }
    let name = user.get("name").cloned().unwrap_or(Value::Null);
    let color = user.get("color").cloned().unwrap_or(Value::Null);
    if name.is_null() {
        return None;
    }
    let ai = user.get("ai").and_then(|v| v.as_bool()).unwrap_or(false);
    let file = state
        .get("file")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    let agent_id = user
        .get("agentId")
        .filter(|v| !v.is_null())
        .cloned()
        .unwrap_or(Value::Null);
    let mut entry = json!({
        "clientId": 0,
        "name": name,
        "color": color,
        "file": file,
        "ai": ai,
        "agentId": agent_id,
    });
    if let Some(o) = entry.as_object_mut() {
        // The legacy AI peer writes into the room doc, so its CRDT client id
        // differs from its awareness id - publish it so browsers can
        // attribute the edits (kept byte-compatible with the Node server).
        if ai && agent_id.is_null() {
            o.insert("docClientId".into(), json!(room_doc_client_id));
        }
    }
    Some(entry)
}

/// Collect live states of an awareness instance as (client_id, parsed state).
pub fn live_states(aw: &Awareness) -> Vec<(u64, Value)> {
    aw.iter()
        .filter(|(_, st)| st.data.is_some())
        .filter_map(|(cid, st)| {
            serde_json::from_str::<Value>(st.data.as_deref()?)
                .ok()
                .map(|v| (cid, v))
        })
        .collect()
}
