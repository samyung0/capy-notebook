package planlimits

import (
	"testing"

	"github.com/samyung0/capy-notebook/server/internal/fieldlimits"
)

func TestSeededCatalogValuesValidate(t *testing.T) {
	free := Limits{
		StorageBytes: 100_000_000, CreditMicros: 1_000_000_000,
		SourceFileBytes:   10 << 20,
		FilesPerWorkspace: 100, FilesPerUpload: 20,
		ImageBytes: 2 << 20, TextFileBytes: 2 << 20, TopicsPerWorkspace: 10,
		ItemBanks: 5, BankQuestions: 100,
	}
	pro := Limits{
		StorageBytes: 1_000_000_000, CreditMicros: 20_000_000_000,
		SourceFileBytes:   30 << 20,
		FilesPerWorkspace: 100, FilesPerUpload: 20,
		ImageBytes: 2 << 20, TextFileBytes: 2 << 20, TopicsPerWorkspace: 20,
		ItemBanks: 50, BankQuestions: 2000,
	}
	if err := validate(TierFree, free); err != nil {
		t.Fatal(err)
	}
	if err := validate(TierPro, pro); err != nil {
		t.Fatal(err)
	}
	if err := validateUpgrade(free, pro); err != nil {
		t.Fatal(err)
	}
}

// Q629, Q630: text files take the flat cap whatever the plan; Excel, and
// every other file, the plan's.
func TestFileBytesHoldsTextFilesToTheTextCap(t *testing.T) {
	limits := Limits{SourceFileBytes: 30 << 20, TextFileBytes: 2 << 20}
	for _, name := range []string{"a.txt", "a.md", "a.json", "a.py", "a.csv", "A.TSV"} {
		if got := limits.FileBytes(name); got != limits.TextFileBytes {
			t.Errorf("%s: %d, want the text cap", name, got)
		}
	}
	for _, name := range []string{"a.xlsx", "a.xls", "a.pdf", "a.docx", "a.png", "a.zip", "README"} {
		if got := limits.FileBytes(name); got != limits.SourceFileBytes {
			t.Errorf("%s: %d, want the plan's cap", name, got)
		}
	}
}

func TestCatalogRejectsUploadCapAboveWorkspaceCap(t *testing.T) {
	err := validate(TierFree, Limits{
		StorageBytes: 1, CreditMicros: 1, SourceFileBytes: 1,
		FilesPerWorkspace: 10, FilesPerUpload: 11, ImageBytes: 1, TextFileBytes: 1, TopicsPerWorkspace: 1,
		ItemBanks: 1, BankQuestions: 1,
	})
	if err == nil {
		t.Fatal("invalid file caps were accepted")
	}
}

// Bank caps are positive, Pro's at least Free's, and no plan's bank holds
// more questions than one request may name.
func TestCatalogValidatesBankCaps(t *testing.T) {
	base := Limits{
		StorageBytes: 1, CreditMicros: 1, SourceFileBytes: 1, FilesPerWorkspace: 1, FilesPerUpload: 1,
		ImageBytes: 1, TextFileBytes: 1, TopicsPerWorkspace: 1, ItemBanks: 5, BankQuestions: 100,
	}
	for name, limits := range map[string]Limits{
		"no banks":          {ItemBanks: 0, BankQuestions: 100},
		"no questions":      {ItemBanks: 5, BankQuestions: 0},
		"past the requests": {ItemBanks: 5, BankQuestions: fieldlimits.BankQuestionIDs + 1},
	} {
		bad := base
		bad.ItemBanks, bad.BankQuestions = limits.ItemBanks, limits.BankQuestions
		if validate(TierPro, bad) == nil {
			t.Errorf("%s was accepted", name)
		}
	}
	fewer := base
	fewer.ItemBanks = 4
	if validateUpgrade(base, fewer) == nil {
		t.Error("pro with fewer banks than free was accepted")
	}
	fewer = base
	fewer.BankQuestions = 99
	if validateUpgrade(base, fewer) == nil {
		t.Error("pro with fewer questions per bank than free was accepted")
	}
}
