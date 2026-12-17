package apimodel

import (
	"github.com/danielgtaylor/huma/v2"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
	"github.com/samyung0/capy-notebook/server/internal/store"
)

// Bounded string types. Each one carries its maximum into the request schema
// through huma.SchemaTransformer, so the OpenAPI document, the orval
// validators, and request validation all read fieldlimits instead of tags.
// Field-level tags such as minLength still apply on top.
type (
	WorkspaceName        string
	WorkspaceDescription string
	ItemBankName         string
	ItemBankDescription  string
	TopicName            string
	TopicDescription     string
	FileName             string
	MaterialTitle        string
	MaterialDescription  string
	ConversationTitle    string
	EventTitle           string
	EventLocation        string
	TaskTitle            string
	LabelName            string
	TagValue             string
	Email                string
	UserName             string
	CommentText          string
	GenerateInstructions string
)

func withMax(s *huma.Schema, max int) *huma.Schema {
	s.MaxLength = &max
	return s
}

func (WorkspaceName) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.WorkspaceName)
}
func (WorkspaceDescription) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.WorkspaceDescription)
}
func (ItemBankName) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.ItemBankName)
}
func (ItemBankDescription) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.ItemBankDescription)
}
func (TopicName) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.TopicName)
}
func (TopicDescription) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.TopicDescription)
}
func (FileName) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.FileName)
}
func (MaterialDescription) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.MaterialDescription)
}
func (MaterialTitle) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.MaterialTitle)
}
func (ConversationTitle) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.ConversationTitle)
}
func (EventTitle) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.EventTitle)
}
func (EventLocation) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.EventLocation)
}
func (TaskTitle) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.TaskTitle)
}
func (LabelName) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.LabelName)
}
func (TagValue) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.TagValue)
}
func (Email) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.Email)
}
func (UserName) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.UserName)
}
func (CommentText) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.Comment)
}
func (GenerateInstructions) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	return withMax(s, fieldlimits.GenerateInstructions)
}

// AssignmentPoints is what a graded Assignment is out of, 1 to
// fieldlimits.AssignmentPoints; AssignmentGrade a member's grade on it, with at
// most one decimal place from 0 (the store holds it to the assignment's points).
type (
	AssignmentPoints int
	AssignmentGrade  float64
)

func (AssignmentPoints) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	low, high := 1.0, float64(fieldlimits.AssignmentPoints)
	s.Minimum, s.Maximum = &low, &high
	return s
}
func (AssignmentGrade) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	low, high, step := 0.0, float64(fieldlimits.AssignmentPoints), 0.1
	s.Minimum, s.Maximum, s.MultipleOf = &low, &high, &step
	return s
}

// Str dereferences an optional bounded field.
func Str[T ~string](p *T) *string {
	if p == nil {
		return nil
	}
	s := string(*p)
	return &s
}

// Empty means restore the Clerk photo on a profile; workspace requests require a value.
type IconID string

func (IconID) TransformSchema(_ huma.Registry, s *huma.Schema) *huma.Schema {
	s.Pattern = "^$|" + store.IconIDPattern
	return s
}
