package mcpserver

import (
	"context"
	"strings"
	"time"

	"github.com/samyung0/capy-notebook/server/internal/bank"
)

type browseBankIn struct {
	TopicID     string   `json:"topic_id,omitempty"`
	QuestionIDs []string `json:"question_ids,omitempty"`
	Cursor      string   `json:"cursor,omitempty"`
}

type browseBankOut struct {
	Exams          *[]bankExam      `json:"exams,omitempty" jsonschema:"With no arguments: the syllabus"`
	AnsweredTopics *[]answeredTopic `json:"answered_topics,omitempty" jsonschema:"With no arguments: the topics the user has answered questions in, latest first"`
	TopicQuestions *[]bankRow       `json:"topic_questions,omitempty" jsonschema:"With topic_id: its questions in order"`
	Questions      *[]bankQuestion  `json:"questions,omitempty" jsonschema:"With question_ids: those questions"`
	NextCursor     string           `json:"next_cursor,omitempty" jsonschema:"Pass as cursor, with the same arguments, for the rest"`
}

type bankExam struct {
	ID       string        `json:"id"`
	Label    string        `json:"label"`
	FullName string        `json:"full_name"`
	Subjects []bankSubject `json:"subjects"`
}

type bankSubject struct {
	ID     string      `json:"id"`
	Label  string      `json:"label"`
	Topics []bankTopic `json:"topics"`
}

type bankTopic struct {
	ID            string `json:"id"`
	Label         string `json:"label"`
	QuestionCount int    `json:"question_count"`
}

type answeredTopic struct {
	TopicID        string    `json:"topic_id"`
	Topic          string    `json:"topic"`
	Subject        string    `json:"subject"`
	Exam           string    `json:"exam"`
	Total          int       `json:"total" jsonschema:"The topic's current questions"`
	Answered       int       `json:"answered"`
	Correct        int       `json:"correct" jsonschema:"Answered with full marks"`
	LastAnsweredAt time.Time `json:"last_answered_at"`
	NextQuestionID *string   `json:"next_question_id" jsonschema:"The next unanswered question in topic order; null once all are answered"`
}

type bankRow struct {
	ID          string   `json:"id"`
	Position    int      `json:"position"`
	Preview     string   `json:"preview"`
	Marks       int      `json:"marks"`
	AnswerTypes []string `json:"answer_types"`
	Score       *float64 `json:"score" jsonschema:"The user's latest score on the question as it is now, 0 to 1; null when not answered"`
}

type bankQuestion struct {
	ID       string         `json:"id"`
	TopicID  string         `json:"topic_id"`
	Position int            `json:"position"`
	Exam     string         `json:"exam"`
	Subject  string         `json:"subject"`
	Topic    string         `json:"topic"`
	Question map[string]any `json:"question" jsonschema:"The question in Capy's stored question format, without answers"`
}

// browseBank reads the bank's routes (§5, D26): GET /api/bank/syllabus and
// /api/bank/progress, paged by subject then answered topic, a topic's GET
// /api/bank/topics/{id}/summary (with the caller's results), or GET
// /api/bank/questions?ids. The bank sits in no workspace, so nothing goes in
// a read log.
func (t *tools) browseBank(ctx context.Context, c *call, in browseBankIn) (browseBankOut, error) {
	var out browseBankOut
	switch {
	case in.TopicID != "" && len(in.QuestionIDs) > 0:
		return out, refusal("give topic_id or question_ids, not both")
	case in.Cursor != "" && len(in.QuestionIDs) > 0:
		return out, refusal("cursor goes with topic_id or no arguments")
	case len(in.QuestionIDs) > 0:
		var batch struct {
			Questions []bank.Detail `json:"questions"`
		}
		if err := t.get(ctx, c, "/api/bank/questions", map[string][]string{"ids": {strings.Join(in.QuestionIDs, ",")}}, &batch); err != nil {
			return out, err
		}
		questions := []bankQuestion{}
		for _, q := range batch.Questions {
			id, _ := q.Question["id"].(string)
			questions = append(questions, bankQuestion{ID: id, TopicID: q.TopicID, Position: q.Position,
				Exam: q.ExamLabel, Subject: q.SubjectLabel, Topic: q.TopicLabel, Question: q.Question})
		}
		out.Questions = &questions
		return out, nil
	case in.TopicID != "":
		var summary struct {
			Questions []struct {
				ID          string   `json:"id"`
				Position    int      `json:"position"`
				Preview     string   `json:"preview"`
				Marks       int      `json:"marks"`
				AnswerTypes []string `json:"answerTypes"`
				Score       *float64 `json:"score"`
			} `json:"questions"`
		}
		if err := t.get(ctx, c, pathOf("bank", "topics", in.TopicID, "summary"), nil, &summary); err != nil {
			return out, err
		}
		rows := make([]bankRow, 0, len(summary.Questions))
		for _, q := range summary.Questions {
			rows = append(rows, bankRow{ID: q.ID, Position: q.Position, Preview: q.Preview, Marks: q.Marks,
				AnswerTypes: q.AnswerTypes, Score: q.Score})
		}
		page, next, err := pageRows(rows, in.Cursor, resultBudget-256, size)
		out.TopicQuestions, out.NextCursor = &page, next
		return out, err
	}
	var syllabus bank.Syllabus
	if err := t.get(ctx, c, "/api/bank/syllabus", nil, &syllabus); err != nil {
		return out, err
	}
	var progress struct {
		Topics []bank.TopicProgress `json:"topics"`
	}
	if err := t.get(ctx, c, "/api/bank/progress", nil, &progress); err != nil {
		return out, err
	}
	// One list of rows, each subject with its exam and then each answered
	// topic, paged by one offset cursor and regrouped by exam.
	var rows []syllabusRow
	for _, e := range syllabus.Exams {
		exam := bankExam{ID: e.ID, Label: e.Label, FullName: e.FullLabel}
		for _, s := range e.Subjects {
			subject := bankSubject{ID: s.ID, Label: s.Label, Topics: []bankTopic{}}
			for _, tp := range s.Topics {
				subject.Topics = append(subject.Topics, bankTopic{ID: tp.ID, Label: tp.Label, QuestionCount: tp.Total})
			}
			rows = append(rows, syllabusRow{Exam: &exam, Subject: &subject})
		}
	}
	for _, p := range progress.Topics {
		rows = append(rows, syllabusRow{Answered: &answeredTopic{TopicID: p.TopicID, Topic: p.TopicLabel,
			Subject: p.SubjectLabel, Exam: p.ExamLabel, Total: p.Total, Answered: p.Answered, Correct: p.Correct,
			LastAnsweredAt: p.LastAnsweredAt, NextQuestionID: p.NextQuestionID}})
	}
	page, next, err := pageRows(rows, in.Cursor, resultBudget-256, size)
	exams, answered := []bankExam{}, []answeredTopic{}
	for _, row := range page {
		if row.Answered != nil {
			answered = append(answered, *row.Answered)
			continue
		}
		if len(exams) == 0 || exams[len(exams)-1].ID != row.Exam.ID {
			exams = append(exams, bankExam{ID: row.Exam.ID, Label: row.Exam.Label, FullName: row.Exam.FullName, Subjects: []bankSubject{}})
		}
		last := &exams[len(exams)-1]
		last.Subjects = append(last.Subjects, *row.Subject)
	}
	out.Exams, out.AnsweredTopics, out.NextCursor = &exams, &answered, next
	return out, err
}

// syllabusRow is one row of browse_bank's no-argument page: a subject with
// its exam, or a topic the user has answered in.
type syllabusRow struct {
	Exam     *bankExam      `json:"exam,omitempty"`
	Subject  *bankSubject   `json:"subject,omitempty"`
	Answered *answeredTopic `json:"answered,omitempty"`
}
