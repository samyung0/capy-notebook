package ops

import (
	"os"
	"regexp"
	"strings"
	"testing"
)

// grantPattern reads deploy/ops-roles.sql's GRANTs: a privilege, an optional
// column list, the table and the role.
var grantPattern = regexp.MustCompile(`(?s)GRANT\s+(SELECT|INSERT|UPDATE|DELETE)\s*(?:\(([^)]*)\))?\s+ON\s+([a-z_]+)\s+TO\s+([a-z_]+);`)

// Every column privilege Ops checks before serving is granted by the file
// operators apply, so a freshly provisioned database passes the check.
func TestOpsRolesFileGrantsEveryRequiredColumn(t *testing.T) {
	body, err := os.ReadFile("../../../deploy/ops-roles.sql")
	if err != nil {
		t.Fatal(err)
	}
	granted := map[string]bool{}
	for _, match := range grantPattern.FindAllStringSubmatch(string(body), -1) {
		privilege, columns, table, role := match[1], match[2], match[3], match[4]
		if strings.TrimSpace(columns) == "" {
			granted[role+" "+privilege+" "+table+".*"] = true
			continue
		}
		for _, column := range strings.Split(columns, ",") {
			granted[role+" "+privilege+" "+table+"."+strings.TrimSpace(column)] = true
		}
	}
	for role, required := range map[string][]columnPrivilege{
		"capy_ops":       readRequiredPrivileges,
		"capy_ops_admin": registryRequiredPrivileges,
	} {
		for _, want := range required {
			prefix := role + " " + want.privilege + " " + want.table + "."
			if !granted[prefix+want.column] && !granted[prefix+"*"] {
				t.Errorf("deploy/ops-roles.sql grants %s no %s on %s.%s", role, want.privilege, want.table, want.column)
			}
		}
	}
}
