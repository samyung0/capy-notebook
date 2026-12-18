package store

import (
	"context"
	"encoding/json"
	"errors"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/cover"
)

// WorkspaceSummary contains only metadata intended for anonymous readers.
// It deliberately does not embed Workspace or any content-bearing model.
type WorkspaceSummary struct {
	Name            string                     `json:"name"`
	Cover           *cover.Cover               `json:"cover,omitempty"`
	Materials       []WorkspaceSummaryMaterial `json:"materials" nullable:"false"`
	IconID          string                     `json:"iconId"`
	IconAsset       string                     `json:"-"`
	IconImageURL    string                     `json:"iconImageUrl,omitempty" readOnly:"true" doc:"A custom icon's image, an hour-stable link; absent for a catalog icon"`
	Author          string                     `json:"author"`
	AuthorAvatarURL string                     `json:"authorAvatarUrl,omitempty"`
	Description     string                     `json:"description"`
	Privacy         Privacy                    `json:"privacy"`
	Tags            []string                   `json:"tags" nullable:"false"`
	Topics          []WorkspaceSummaryTopic    `json:"topics" nullable:"false"`
	Files           []WorkspaceSummaryFile     `json:"files" nullable:"false" doc:"Unfiled files"`
}

type WorkspaceSummaryMaterial struct {
	Title string `json:"title"`
	Kind  string `json:"kind" enum:"quiz,flashcards"`
}

type WorkspaceSummaryTopic struct {
	Name  string                 `json:"name"`
	Files []WorkspaceSummaryFile `json:"files" nullable:"false"`
}

// WorkspaceSummaryFile is the only file metadata an anonymous reader sees.
type WorkspaceSummaryFile struct {
	Name         string    `json:"name"`
	MaterialKind string    `json:"materialKind,omitempty" enum:"note,diagram,mindmap" doc:"For workspace documents, the kind to display alongside the title"`
	SizeBytes    int64     `json:"sizeBytes"`
	Thumbnail    string    `json:"thumbnail,omitempty" pattern:"^[a-f0-9]{32}$" doc:"Opaque reference to a shared thumbnail, scoped to this workspace"`
	AddedAt      time.Time `json:"addedAt"`
}

var ErrSummaryTooLarge = errors.New("workspace summary exceeds public response limit")

// Both the outline and a later thumbnail request check current visibility.
// Scope the opaque reference to a single workspace, even for cloned files.
const summaryAccess = `w.id=$1 AND w.privacy IN ('link','public')
   AND owner.deleted_at IS NULL AND owner.deletion_requested_at IS NULL
   AND owner.suspended_at IS NULL`

const summaryFileAccess = `f.workspace_id=$1 AND f.trashed_at IS NULL AND NOT f.hidden`
const summaryThumbnail = `CASE WHEN f.thumbnail_key LIKE 'thumbs/%.webp' AND f.thumbnail_bytes <= 131072
   THEN left(encode(sha256(convert_to(f.workspace_id || ':' || f.thumbnail_key, 'UTF8')), 'hex'),32) END`

func (s *Store) PublicWorkspaceThumbnail(ctx context.Context, id, ref string) (string, error) {
	var key string
	err := s.pool.QueryRow(ctx, `SELECT f.thumbnail_key FROM files f
   JOIN workspaces w ON w.id=f.workspace_id JOIN users owner ON owner.id=w.user_id
   WHERE `+summaryAccess+` AND `+summaryFileAccess+`
     AND `+summaryThumbnail+`=$2 LIMIT 1`, id, ref).Scan(&key)
	if isNoRows(err) {
		return "", ErrNotFound
	}
	return key, err
}

// PublicWorkspaceSummary reads visibility, owner lifecycle, and metadata in one
// SQL snapshot. Quota restricts writes, so an over-quota owner remains readable.
func (s *Store) PublicWorkspaceSummary(ctx context.Context, id string) (WorkspaceSummary, error) {
	var out WorkspaceSummary
	var body []byte
	var icon string
	err := s.pool.QueryRow(ctx, `
 WITH visible_materials AS (
   SELECT m.topic_id, m.position, m.id, m.created_at, m.updated_at, m.size_bytes, m.title, m.kind
   FROM materials m WHERE m.workspace_id=$1 AND m.trashed_at IS NULL
     AND m.parent_material_id IS NULL AND NOT `+materialHiddenSQL+`
     AND m.kind IN ('note','quiz','flashcards','diagram','mindmap')
 ), listed AS (
   SELECT f.topic_id, f.position, false AS document, f.added_at, f.id, jsonb_strip_nulls(jsonb_build_object(
     'name', f.name, 'sizeBytes', f.size_bytes, 'addedAt', f.added_at,
     'thumbnail', `+summaryThumbnail+`)) AS entry
   FROM files f WHERE `+summaryFileAccess+`
   UNION ALL
   SELECT topic_id, position, true, created_at, id, jsonb_build_object(
     'name', title, 'sizeBytes', size_bytes, 'addedAt', created_at, 'materialKind', kind)
   FROM visible_materials WHERE kind IN ('note','diagram','mindmap')
 ), grouped AS (
   SELECT topic_id, jsonb_agg(entry ORDER BY position, document, added_at DESC, id) AS entries
   FROM listed GROUP BY topic_id
 )
 SELECT jsonb_build_object(
   'cover', w.cover,
   'materials', COALESCE((SELECT jsonb_agg(jsonb_build_object('kind', kind, 'title', title)
      ORDER BY updated_at DESC, id) FROM visible_materials
      WHERE kind IN ('quiz','flashcards')), '[]'::jsonb),
   'name', w.name, 'iconId', w.icon_id, 'author', COALESCE(owner.name, ''), 'authorAvatarUrl', COALESCE('/icons/' || NULLIF(owner.avatar_icon_id,'') || '.svg', owner.avatar_url, ''), 'description', w.description, 'privacy', w.privacy,
   'tags', COALESCE((SELECT jsonb_agg(t.name ORDER BY t.name)
     FROM entity_tags et JOIN tags t ON t.id=et.tag_id WHERE et.workspace_id=w.id), '[]'::jsonb),
   'topics', COALESCE((SELECT jsonb_agg(jsonb_build_object('name', c.name,
     'files', COALESCE(g.entries, '[]'::jsonb))
     ORDER BY c.position, c.id)
     FROM (SELECT id, name, position FROM topics WHERE workspace_id=w.id
       ORDER BY position, id LIMIT 1001) c LEFT JOIN grouped g ON g.topic_id=c.id), '[]'::jsonb),
   'files', COALESCE((SELECT entries FROM grouped WHERE topic_id IS NULL), '[]'::jsonb)
 ), COALESCE(w.icon_asset_id, '')
 FROM workspaces w JOIN users owner ON owner.id=w.user_id
 WHERE `+summaryAccess, id).Scan(&body, &icon)
	if isNoRows(err) {
		return out, ErrNotFound
	}
	if err != nil {
		return out, err
	}
	// No partial outline: unusually large workspaces fail explicitly.
	if len(body) > 256*1024 {
		return out, ErrSummaryTooLarge
	}
	if err := json.Unmarshal(body, &out); err != nil {
		return WorkspaceSummary{}, err
	}
	if len(out.Topics) > 1000 {
		return WorkspaceSummary{}, ErrSummaryTooLarge
	}
	out.IconAsset = icon
	return out, nil
}
