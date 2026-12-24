//! Who is in a project, on any of its documents: the Collaborators list is the project's, not the open sheet's.
//!
//! Each document's actor knows who has that document open (doc_actor.rs `Roster`).  GET /api/projects/{id}/peers
//! asks the actors of the project's documents and answers with everyone, by document.  A join or a leave tells the
//! project's other open documents (`project_peers`), so their lists follow without polling.

use std::time::Duration;

use axum::extract::{Path, State};
use axum::response::{IntoResponse, Response};
use axum::Json;
use serde_json::json;
use uuid::Uuid;

use crate::access::{self, Viewer};
use crate::doc_actor::DocMsg;
use crate::error::{AppError, AppResult};
use crate::persist;
use crate::AppState;

/// GET /api/projects/{id}/peers: `{ docs: [{ docId, path, docType, peers: [PeerInfo] }] }`, documents nobody has open left out.
pub async fn project_peers(State(state): State<AppState>, viewer: Viewer, Path(id): Path<Uuid>) -> AppResult<Response> {
    if access::resolve(&state.pool, &viewer, id).await?.is_none() {
        return Err(if viewer.user.is_some() { AppError::Forbidden } else { AppError::Unauthorized });
    }
    let mut docs = Vec::new();
    for doc in persist::project_documents(&state.pool, id).await? {
        let Some(tx) = state.registry.existing(doc.id) else { continue };
        let (reply, rx) = tokio::sync::oneshot::channel();
        if tx.send(DocMsg::Roster { reply }).await.is_err() {
            continue;
        }
        let Ok(Ok(peers)) = tokio::time::timeout(Duration::from_secs(2), rx).await else { continue };
        if !peers.is_empty() {
            docs.push(json!({ "docId": doc.id, "path": doc.path, "docType": doc.doc_type, "peers": peers }));
        }
    }
    Ok(Json(json!({ "docs": docs })).into_response())
}

/// Somebody opened or left a document of the project: its other open documents read the list again.
pub fn changed(state: &AppState, project_id: Uuid, except: Uuid) {
    let state = state.clone();
    tokio::spawn(async move {
        // the join or leave goes through the document's own mailbox first
        tokio::time::sleep(Duration::from_millis(150)).await;
        let Ok(docs) = persist::project_documents(&state.pool, project_id).await else { return };
        for d in docs.iter().filter(|d| d.id != except) {
            let payload = json!({ "type": "project_peers", "docId": d.id, "projectId": project_id });
            state.doc_event(d.id, DocMsg::Notice { payload }).await;
        }
    });
}
